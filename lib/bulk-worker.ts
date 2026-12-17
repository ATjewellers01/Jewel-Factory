/**
 * Background worker for bulk catalogue upload. Postgres is the queue:
 *   QUEUED -> PROCESSING -> DONE | FAILED
 * Up to BULK_CONCURRENCY (default 3) items run at once. Each item is claimed with
 * `FOR UPDATE SKIP LOCKED`, so two workers can never take the same row. A failed
 * item goes back to QUEUED with a short wait (locked_at in the future) and is
 * tried up to MAX_ATTEMPTS times before it is marked FAILED. Items stuck in
 * PROCESSING (server restarted mid-way) are picked up again after STUCK_MINUTES.
 * See docs/BULK_CATALOG_UPLOAD.md.
 */
import crypto from 'node:crypto';

import type { BulkRowValue } from '@/lib/bulk-upload-rows';
import { addProductImage, createManufacturerProduct } from '@/lib/db/manufacturer-catalog';
import { indexManufacturerProduct } from '@/lib/db/indexing';
import { getServerEnv } from '@/lib/env';
import { prisma } from '@/lib/prisma';
import { manufacturerFolder, putObject } from '@/lib/storage';

const CONCURRENCY = Math.max(1, Number(process.env.BULK_CONCURRENCY) || 3);
const MAX_ATTEMPTS = 3;
const STUCK_MINUTES = 6;
const AI_TIMEOUT_MS = 150_000;
const ITEM_HARD_LIMIT_MS = 240_000; // one item can never hold a lane longer than this
const BACKOFF_SECONDS = [20, 60]; // wait before try 2, try 3

const g = globalThis as unknown as { __bulkWorkerRunning?: boolean; __bulkWorkerTimer?: NodeJS.Timeout };

function aiBase(): string | null {
  const url = getServerEnv().AI_FEATURES_URL;
  if (!url) return null;
  return url.replace(/\/$/, '').replace(/^https?:\/\/[^/]+/i, (m) => m.toLowerCase());
}

/** Atomically take the next ready item. Returns its id, or null when nothing is ready. */
async function claimNext(): Promise<string | null> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE bulk_upload_items
       SET status = 'PROCESSING', locked_at = now(), attempts = attempts + 1, updated_at = now()
     WHERE id = (
       SELECT id FROM bulk_upload_items
        WHERE (status = 'QUEUED' AND (locked_at IS NULL OR locked_at <= now()))
           OR (status = 'PROCESSING' AND locked_at < now() - (${STUCK_MINUTES} * interval '1 minute'))
        ORDER BY created_at, row_number
        FOR UPDATE SKIP LOCKED
        LIMIT 1)
    RETURNING id`;
  return rows[0]?.id ?? null;
}

/** AI background cleanup (existing AI-Features /catalog). Returns PNG bytes. */
async function cleanWithAi(raw: Buffer, rawName: string, value: BulkRowValue): Promise<Buffer> {
  const base = aiBase();
  if (!base) throw new Error('AI is not configured (AI_FEATURES_URL).');
  const fd = new FormData();
  fd.append('image', new Blob([new Uint8Array(raw)]), rawName);
  fd.append('category', value.category);
  if (value.subCategory) fd.append('subCategory', value.subCategory);
  const headers: Record<string, string> = {};
  const key = getServerEnv().AI_FEATURES_API_KEY;
  if (key) headers['x-api-key'] = key;

  const res = await fetch(`${base}/catalog`, { method: 'POST', headers, body: fd, signal: AbortSignal.timeout(AI_TIMEOUT_MS) });
  const text = await res.text();
  if (!res.ok) throw new Error(`AI service ${res.status}: ${text.slice(0, 160)}`);
  const json = JSON.parse(text) as { imageBase64?: string };
  if (!json.imageBase64) throw new Error('AI service returned no image.');
  return Buffer.from(json.imageBase64, 'base64');
}

/** Failed try: back to QUEUED after a short wait, or FAILED once the tries are used up. */
async function requeueOrFail(id: string, message: string): Promise<void> {
  const item = await prisma.bulkUploadItem.findUnique({ where: { id }, select: { attempts: true, status: true } });
  if (!item || item.status === 'DONE') return;
  if (item.attempts >= MAX_ATTEMPTS) {
    await prisma.bulkUploadItem.update({ where: { id }, data: { status: 'FAILED', error: message, lockedAt: null } });
  } else {
    const wait = BACKOFF_SECONDS[item.attempts - 1] ?? 60;
    await prisma.bulkUploadItem.update({
      where: { id },
      data: { status: 'QUEUED', error: message, lockedAt: new Date(Date.now() + wait * 1000) },
    });
  }
}

async function processItem(id: string): Promise<void> {
  const item = await prisma.bulkUploadItem.findUnique({
    where: { id },
    include: { batch: { select: { manufacturerId: true, skipAi: true } } },
  });
  if (!item) return;
  const mfrId = item.batch.manufacturerId;
  const value = item.data as unknown as BulkRowValue;

  try {
    if (item.attempts > MAX_ATTEMPTS) throw new Error('Gave up after too many attempts.');

    // 1. The design row (created once; a retry never makes a second one).
    let productId = item.productId;
    if (!productId) {
      const product = await createManufacturerProduct(mfrId, {
        category: value.category,
        subCategory: value.subCategory ?? undefined,
        subCategory2: value.subCategory2,
        purity: value.purity ?? undefined,
        grossWeightGrams: value.grossWeightGrams,
        netWeightGrams: value.netWeightGrams,
        pieces: value.pieces,
        size: value.size,
        karigarCode: value.karigarCode,
        expectedDate: value.expectedDate,
        status: 'DRAFT',
      });
      productId = product.id;
      await prisma.bulkUploadItem.update({ where: { id }, data: { productId } });
    }

    // 2. The catalogue photo (skipped if an earlier try already attached one).
    const hasImage = await prisma.manufacturerProductImage.count({ where: { productId } });
    if (hasImage === 0) {
      let image: { publicId: string; secureUrl: string };
      if (item.batch.skipAi) {
        image = { publicId: item.rawImageKey, secureUrl: item.rawImageUrl };
      } else {
        const rawRes = await fetch(item.rawImageUrl, { signal: AbortSignal.timeout(60_000) });
        if (!rawRes.ok) throw new Error(`Could not read the uploaded photo (${rawRes.status}).`);
        const raw = Buffer.from(await rawRes.arrayBuffer());
        const cleaned = await cleanWithAi(raw, `${item.sku}.jpg`, value);
        image = await putObject({
          key: `${manufacturerFolder(mfrId, 'catalog')}/${crypto.randomUUID()}`,
          body: cleaned,
          contentType: 'image/png',
        });
      }
      await addProductImage(mfrId, productId, { cloudinaryPublicId: image.publicId, secureUrl: image.secureUrl, isPrimary: true });
    }

    await prisma.bulkUploadItem.update({ where: { id }, data: { status: 'DONE', error: null, lockedAt: null } });
    void indexManufacturerProduct(productId).catch(() => undefined); // similar-search index, never blocks
  } catch (err) {
    const message = (err instanceof Error ? err.message : 'Unknown error').slice(0, 300);
    console.error('[bulk-worker] item failed', id, message);
    await requeueOrFail(id, message);
  }
}

async function lane(): Promise<void> {
  for (;;) {
    const id = await claimNext();
    if (!id) return;
    // Hard stop: if anything hangs, free the lane and let the retry logic handle the item.
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ITEM_HARD_LIMIT_MS);
    });
    const outcome = await Promise.race([processItem(id).then(() => 'ok' as const), limit]);
    clearTimeout(timer);
    if (outcome === 'timeout') await requeueOrFail(id, 'Took too long (timed out).');
  }
}

/** If some items are only waiting out their retry delay, wake up when the first one is ready. */
async function scheduleWake(): Promise<void> {
  const next = await prisma.bulkUploadItem.findFirst({
    where: { status: 'QUEUED', lockedAt: { gt: new Date() } },
    orderBy: { lockedAt: 'asc' },
    select: { lockedAt: true },
  });
  if (!next?.lockedAt) return;
  if (g.__bulkWorkerTimer) clearTimeout(g.__bulkWorkerTimer);
  const delay = Math.max(1000, next.lockedAt.getTime() - Date.now() + 500);
  g.__bulkWorkerTimer = setTimeout(() => void kickBulkWorker(), delay);
}

/** Start processing (safe to call any time; does nothing if already running). */
export async function kickBulkWorker(): Promise<void> {
  if (g.__bulkWorkerRunning) return;
  g.__bulkWorkerRunning = true;
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, () => lane()));
  } catch (err) {
    console.error('[bulk-worker] crashed', err);
  } finally {
    g.__bulkWorkerRunning = false;
  }
  await scheduleWake().catch(() => undefined);
}
