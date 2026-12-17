import { Hono } from 'hono';
import { z } from 'zod';

import {
  MAX_BULK_ROWS,
  validateRow,
  type BulkRowValue,
  type RawRow,
  type TaxonomyLike,
} from '@/lib/bulk-upload-rows';
import { kickBulkWorker } from '@/lib/bulk-worker';
import { createBulkBatch, getBulkBatch, listBulkBatches, publishBulkBatch, retryBulkItems } from '@/lib/db/bulk-upload';
import { getManufacturerTaxonomy } from '@/lib/db/taxonomy';
import { getPublicBaseUrl, manufacturerFolder, publicIdBelongsToManufacturer, signUpload } from '@/lib/storage';
import { sendData, sendError } from '../envelope';
import { manufacturerGuard, type AppEnv } from '../guards';
import { jsonValidator } from '../validation';

/**
 * Bulk catalogue upload. Items are saved QUEUED and a background worker
 * (lib/bulk-worker.ts) turns each into a draft design. See docs/BULK_CATALOG_UPLOAD.md.
 *
 *   POST /bulk-uploads/sign   -> presigned S3 PUT for ONE raw photo
 *   POST /bulk-uploads        -> validate every row again + create the batch
 *   GET  /bulk-uploads        -> recent batches with status counts
 *   GET  /bulk-uploads/:id    -> one batch with its items
 *   POST /bulk-uploads/:id/retry    -> re-queue failed item(s)  { itemId? }
 *   POST /bulk-uploads/:id/publish  -> make the batch's finished drafts Active
 */
export const manufacturerBulkRoutes = new Hono<AppEnv>();
manufacturerBulkRoutes.use('/bulk-uploads', manufacturerGuard);
manufacturerBulkRoutes.use('/bulk-uploads/*', manufacturerGuard);

manufacturerBulkRoutes.post('/bulk-uploads/sign', async (c) => {
  try {
    const signed = await signUpload({
      folder: manufacturerFolder(c.get('manufacturerId'), 'raw'),
      bucket: 'catalog',
    });
    return sendData(c, signed);
  } catch (err) {
    return sendError(c, 'upstream_failed', err instanceof Error ? err.message : 'Object storage not configured', 503);
  }
});

const CreateBody = z.object({
  fileName: z.string().max(200).nullish(),
  skipAi: z.boolean().optional(),
  items: z
    .array(
      z.object({
        rowNumber: z.number().int().positive(),
        row: z.record(z.string(), z.string()),
        rawImageKey: z.string().min(1),
      }),
    )
    .min(1, 'Add at least one design.')
    .max(MAX_BULK_ROWS, `A batch can hold at most ${MAX_BULK_ROWS} designs.`),
});

manufacturerBulkRoutes.post('/bulk-uploads', jsonValidator(CreateBody), async (c) => {
  const mfrId = c.get('manufacturerId');
  const body = c.req.valid('json');

  // Same rules as the browser preview, run against the manufacturer's real taxonomy.
  const tree = await getManufacturerTaxonomy(mfrId);
  const tax: TaxonomyLike = {
    categories: tree.categories.map((x) => x.name),
    purities: tree.purities.map((x) => x.name),
    subCategories1For: (cat) => tree.categories.find((x) => x.name === cat)?.subCategories1.map((s) => s.name) ?? [],
    subCategories2For: (cat, s1) =>
      tree.categories.find((x) => x.name === cat)?.subCategories1.find((s) => s.name === s1)?.subCategories2.map((s) => s.name) ?? [],
  };

  const base = getPublicBaseUrl();
  const problems: string[] = [];
  const seen = new Set<string>();
  const items: { rowNumber: number; value: BulkRowValue; rawImageKey: string; rawImageUrl: string }[] = [];

  for (const it of body.items) {
    const result = validateRow(it.row as RawRow, tax);
    if (!result.ok) {
      problems.push(`Row ${it.rowNumber}: ${result.errors.join('; ')}`);
      continue;
    }
    const skuKey = result.value.sku.toLowerCase();
    if (seen.has(skuKey)) {
      problems.push(`Row ${it.rowNumber}: SKU "${result.value.sku}" is repeated`);
      continue;
    }
    seen.add(skuKey);

    // The photo must be one this manufacturer just uploaded to the raw folder.
    const key = it.rawImageKey;
    const okKey =
      publicIdBelongsToManufacturer(key, mfrId) &&
      key.startsWith(`${manufacturerFolder(mfrId, 'raw')}/`) &&
      !key.includes('..');
    if (!okKey) {
      problems.push(`Row ${it.rowNumber}: photo upload is not valid`);
      continue;
    }
    items.push({ rowNumber: it.rowNumber, value: result.value, rawImageKey: key, rawImageUrl: `${base}/${key}` });
  }

  if (problems.length > 0) {
    const shown = problems.slice(0, 5).join(' • ');
    const more = problems.length > 5 ? ` (+${problems.length - 5} more)` : '';
    return sendError(c, 'validation_failed', `${shown}${more}`, 400);
  }

  const batch = await createBulkBatch(mfrId, {
    fileName: body.fileName ?? null,
    skipAi: body.skipAi ?? false,
    items,
  });
  void kickBulkWorker();
  return sendData(c, batch, 201);
});

manufacturerBulkRoutes.get('/bulk-uploads', async (c) => {
  return sendData(c, await listBulkBatches(c.get('manufacturerId')));
});

manufacturerBulkRoutes.get('/bulk-uploads/:id', async (c) => {
  const batch = await getBulkBatch(c.get('manufacturerId'), c.req.param('id'));
  if (!batch) return sendError(c, 'not_found', 'Batch not found', 404);
  // Opening the page also nudges the worker, in case the server restarted.
  if (batch.counts.QUEUED > 0 || batch.counts.PROCESSING > 0) void kickBulkWorker();
  return sendData(c, batch);
});

manufacturerBulkRoutes.post('/bulk-uploads/:id/retry', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { itemId?: unknown };
  const itemId = typeof body.itemId === 'string' ? body.itemId : undefined;
  const result = await retryBulkItems(c.get('manufacturerId'), c.req.param('id'), itemId);
  if (result.count > 0) void kickBulkWorker();
  return sendData(c, { retried: result.count });
});

manufacturerBulkRoutes.post('/bulk-uploads/:id/publish', async (c) => {
  const result = await publishBulkBatch(c.get('manufacturerId'), c.req.param('id'));
  return sendData(c, { published: result.count });
});

