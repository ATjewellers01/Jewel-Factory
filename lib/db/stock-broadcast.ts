import { prisma } from '@/lib/prisma';
import { sendStockBroadcastWhatsApp, toWhatsAppNumber } from '@/lib/whatsapp';

/** Retailers a manufacturer can broadcast to: approved + active, with a usable mobile. */
export async function listBroadcastAudience(manufacturerId: string) {
  const stores = await prisma.store.findMany({
    where: { manufacturerId, registrationStatus: 'APPROVED', isActive: true },
    orderBy: { name: 'asc' },
    select: { id: true, name: true, ownerName: true, ownerPhone: true, phone: true, city: true, badgeLabel: true },
  });
  return stores.map((s) => {
    const phone = s.ownerPhone ?? s.phone;
    return {
      id: s.id,
      name: s.name,
      ownerName: s.ownerName,
      city: s.city,
      badgeLabel: s.badgeLabel,
      // Only the last 4 digits go to the browser; the full number stays server-side.
      phoneHint: phone ? `•••• ${phone.replace(/\D/g, '').slice(-4)}` : null,
      canSend: toWhatsAppNumber(phone) !== null,
    };
  });
}

/** Active designs that have a photo — the picker's source. */
export async function listBroadcastProducts(manufacturerId: string, search?: string) {
  const products = await prisma.manufacturerProduct.findMany({
    where: {
      manufacturerId,
      status: 'ACTIVE',
      images: { some: {} },
      ...(search ? { designNumber: { contains: search, mode: 'insensitive' } } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: 60,
    select: {
      id: true,
      designNumber: true,
      category: true,
      images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1, select: { secureUrl: true } },
    },
  });
  return products.map((p) => ({ id: p.id, designNumber: p.designNumber, category: p.category, imageUrl: p.images[0]?.secureUrl ?? null }));
}

export async function createBroadcast(
  manufacturerId: string,
  input: { message: string; productIds: string[]; storeIds: string[]; audienceLabel?: string | null },
) {
  // Re-derive everything from the DB: photos and recipients must belong to this manufacturer.
  const products = await prisma.manufacturerProduct.findMany({
    where: { id: { in: input.productIds }, manufacturerId, status: 'ACTIVE' },
    select: { id: true, designNumber: true, images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1, select: { secureUrl: true } } },
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  const ordered = input.productIds.map((id) => byId.get(id)).filter((p): p is NonNullable<typeof p> => !!p && p.images.length > 0);
  if (ordered.length !== input.productIds.length) return { error: 'One or more selected designs are unavailable or have no photo.' as const };

  const stores = await prisma.store.findMany({
    where: { id: { in: input.storeIds }, manufacturerId, registrationStatus: 'APPROVED', isActive: true },
    select: { id: true, name: true, ownerPhone: true, phone: true },
  });
  if (stores.length === 0) return { error: 'No valid recipients selected.' as const };

  const broadcast = await prisma.stockBroadcast.create({
    data: {
      manufacturerId,
      message: input.message,
      imageUrls: ordered.map((p) => p.images[0].secureUrl),
      designNumbers: ordered.map((p) => p.designNumber),
      audienceLabel: input.audienceLabel ?? null,
      recipients: {
        create: stores.map((s) => {
          const phone = s.ownerPhone ?? s.phone;
          const valid = toWhatsAppNumber(phone) !== null;
          return {
            storeId: s.id,
            storeName: s.name,
            phone,
            // No usable number: record the failure now instead of ever attempting a send.
            status: valid ? ('PENDING' as const) : ('FAILED' as const),
            error: valid ? null : 'No valid WhatsApp mobile number on file.',
          };
        }),
      },
    },
    select: { id: true },
  });
  return { id: broadcast.id };
}

export async function listBroadcasts(manufacturerId: string) {
  const rows = await prisma.stockBroadcast.findMany({
    where: { manufacturerId },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: { id: true, message: true, designNumbers: true, imageUrls: true, audienceLabel: true, createdAt: true },
  });
  if (rows.length === 0) return [];
  const grouped = await prisma.stockBroadcastRecipient.groupBy({
    by: ['broadcastId', 'status'],
    where: { broadcastId: { in: rows.map((r) => r.id) } },
    _count: { _all: true },
  });
  return rows.map((r) => {
    const counts = { PENDING: 0, SENDING: 0, SENT: 0, FAILED: 0 };
    for (const g of grouped) if (g.broadcastId === r.id) counts[g.status] = g._count._all;
    return { ...r, counts };
  });
}

export async function getBroadcast(manufacturerId: string, id: string) {
  return prisma.stockBroadcast.findFirst({
    where: { id, manufacturerId },
    include: {
      recipients: {
        orderBy: { storeName: 'asc' },
        // phone is deliberately not selected — never sent back to the browser.
        select: { id: true, storeId: true, storeName: true, status: true, error: true, attempts: true, sentAt: true },
      },
    },
  });
}

const STALE_SENDING_MS = 10 * 60 * 1000;
const CONCURRENCY = 4;

/**
 * Sends every PENDING recipient (plus FAILED ones when `retryFailed`) of one
 * broadcast. Each row is claimed atomically (status -> SENDING) so two runs
 * (double click, retry during a send) can never message the same retailer twice.
 * Returns the number of rows this call attempted.
 */
export async function runBroadcast(manufacturerId: string, id: string, opts: { retryFailed?: boolean; recipientId?: string } = {}) {
  const broadcast = await prisma.stockBroadcast.findFirst({ where: { id, manufacturerId } });
  if (!broadcast) return 0;
  const { message } = broadcast;

  const statuses = opts.retryFailed ? (['PENDING', 'FAILED'] as const) : (['PENDING'] as const);
  const candidates = await prisma.stockBroadcastRecipient.findMany({
    where: {
      broadcastId: id,
      ...(opts.recipientId ? { id: opts.recipientId } : {}),
      OR: [{ status: { in: [...statuses] } }, { status: 'SENDING', updatedAt: { lt: new Date(Date.now() - STALE_SENDING_MS) } }],
    },
    select: { id: true, storeId: true, storeName: true, phone: true, status: true, updatedAt: true },
  });

  const images = broadcast.imageUrls.map((url, i) => ({ url, designNumber: broadcast.designNumbers[i] ?? '' }));
  let attempted = 0;
  const queue = [...candidates];

  async function worker() {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const claimed = await prisma.stockBroadcastRecipient.updateMany({
        where: { id: r.id, status: r.status, updatedAt: r.updatedAt },
        data: { status: 'SENDING', error: null, attempts: { increment: 1 } },
      });
      if (claimed.count === 0) continue; // someone else took it
      attempted++;
      const store = await prisma.store.findUnique({ where: { id: r.storeId }, select: { ownerName: true, ownerPhone: true, phone: true } });
      const result = await sendStockBroadcastWhatsApp({
        to: store?.ownerPhone ?? store?.phone ?? r.phone,
        name: store?.ownerName ?? r.storeName,
        message,
        images,
      });
      await prisma.stockBroadcastRecipient.update({
        where: { id: r.id },
        data: result.ok
          ? { status: 'SENT', sentAt: new Date(), waMessageId: result.messageId, error: null }
          : { status: 'FAILED', error: result.error },
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));
  return attempted;
}
