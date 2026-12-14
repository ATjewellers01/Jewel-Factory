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
  return { ...batch, counts };
}
