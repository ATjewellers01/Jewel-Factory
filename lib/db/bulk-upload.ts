import type { Prisma } from '@prisma/client';

import type { BulkRowValue } from '@/lib/bulk-upload-rows';
import { prisma } from '@/lib/prisma';

export type NewBulkItem = {
  rowNumber: number;
  value: BulkRowValue;
  rawImageKey: string;
  rawImageUrl: string;
};

export async function createBulkBatch(
  manufacturerId: string,
  input: { fileName?: string | null; skipAi: boolean; items: NewBulkItem[] },
) {
  return prisma.bulkUploadBatch.create({
    data: {
      manufacturerId,
      fileName: input.fileName ?? null,
      skipAi: input.skipAi,
      totalItems: input.items.length,
      items: {
        create: input.items.map((i) => ({
          rowNumber: i.rowNumber,
          sku: i.value.sku,
          data: i.value as unknown as Prisma.InputJsonValue,
          rawImageKey: i.rawImageKey,
          rawImageUrl: i.rawImageUrl,
        })),
      },
    },
    select: { id: true, totalItems: true },
  });
}

type Counts = { QUEUED: number; PROCESSING: number; DONE: number; FAILED: number };
const emptyCounts = (): Counts => ({ QUEUED: 0, PROCESSING: 0, DONE: 0, FAILED: 0 });

export async function listBulkBatches(manufacturerId: string) {
  const batches = await prisma.bulkUploadBatch.findMany({
    where: { manufacturerId },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: { id: true, fileName: true, totalItems: true, skipAi: true, createdAt: true },
  });
  if (batches.length === 0) return [];
  const grouped = await prisma.bulkUploadItem.groupBy({
    by: ['batchId', 'status'],
    where: { batchId: { in: batches.map((b) => b.id) } },
    _count: { _all: true },
  });
  const byBatch = new Map<string, Counts>();
  for (const g of grouped) {
    const c = byBatch.get(g.batchId) ?? emptyCounts();
    c[g.status] = g._count._all;
    byBatch.set(g.batchId, c);
  }
  return batches.map((b) => ({ ...b, counts: byBatch.get(b.id) ?? emptyCounts() }));
}

export async function getBulkBatch(manufacturerId: string, id: string) {
  const batch = await prisma.bulkUploadBatch.findFirst({
    where: { id, manufacturerId },
    select: {
      id: true, fileName: true, totalItems: true, skipAi: true, createdAt: true,
      items: {
        orderBy: { rowNumber: 'asc' },
        select: {
          id: true, rowNumber: true, sku: true, data: true, rawImageUrl: true,
          status: true, error: true, attempts: true, productId: true,
        },
      },
    },
  });
  if (!batch) return null;
  const counts = emptyCounts();
  for (const i of batch.items) counts[i.status] += 1;

  // productId is a plain string (no FK), so look the designs up to show Draft/Active.
  const productIds = batch.items.map((i) => i.productId).filter((x): x is string => !!x);
  const products = productIds.length
    ? await prisma.manufacturerProduct.findMany({
        where: { id: { in: productIds }, manufacturerId },
        select: { id: true, designNumber: true, status: true },
      })
    : [];
  const byId = new Map(products.map((p) => [p.id, p]));
  const items = batch.items.map((i) => ({
    ...i,
    designNumber: (i.productId && byId.get(i.productId)?.designNumber) || null,
    productStatus: (i.productId && byId.get(i.productId)?.status) || null,
  }));
  return { ...batch, items, counts };
}

/** Put FAILED items back in the queue (one item, or every failed item in the batch). */
export async function retryBulkItems(manufacturerId: string, batchId: string, itemId?: string) {
  return prisma.bulkUploadItem.updateMany({
    where: { batchId, status: 'FAILED', ...(itemId ? { id: itemId } : {}), batch: { manufacturerId } },
    data: { status: 'QUEUED', attempts: 0, error: null, lockedAt: null },
  });
}

/** Make every finished design of the batch Active (publish). Only drafts are touched. */
export async function publishBulkBatch(manufacturerId: string, batchId: string) {
  const items = await prisma.bulkUploadItem.findMany({
    where: { batchId, status: 'DONE', productId: { not: null }, batch: { manufacturerId } },
    select: { productId: true },
  });
  const ids = items.map((i) => i.productId).filter((x): x is string => !!x);
  if (ids.length === 0) return { count: 0 };
  return prisma.manufacturerProduct.updateMany({
    where: { id: { in: ids }, manufacturerId, status: 'DRAFT' },
    data: { status: 'ACTIVE' },
  });
}
