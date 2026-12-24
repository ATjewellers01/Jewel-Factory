import { Hono } from 'hono';
import { z } from 'zod';

import { createBroadcast, getBroadcast, listBroadcastAudience, listBroadcastProducts, listBroadcasts, runBroadcast } from '@/lib/db/stock-broadcast';
import { isWhatsAppConfigured, MAX_BROADCAST_IMAGES } from '@/lib/whatsapp';
import { sendData, sendError } from '../envelope';
import { manufacturerGuard, type AppEnv } from '../guards';
import { jsonValidator } from '../validation';

/**
 * New-stock WhatsApp broadcast (manufacturer -> purchase managers).
 *
 *   GET  /broadcasts/options        -> { configured, products, audience, badgeLabels }
 *   POST /broadcasts                -> create + start sending; REQUIRES confirmed:true
 *   GET  /broadcasts                -> recent broadcasts with Sent/Failed counts
 *   GET  /broadcasts/:id            -> one broadcast with per-recipient status
 *   POST /broadcasts/:id/retry      -> re-send FAILED recipients { recipientId? }
 *
 * Nothing is ever sent without the explicit confirmed flag from the preview step.
 */
export const manufacturerBroadcastRoutes = new Hono<AppEnv>();
manufacturerBroadcastRoutes.use('/broadcasts', manufacturerGuard);
manufacturerBroadcastRoutes.use('/broadcasts/*', manufacturerGuard);

manufacturerBroadcastRoutes.get('/broadcasts/options', async (c) => {
  const manufacturerId = c.get('manufacturerId');
  const [products, audience] = await Promise.all([
    listBroadcastProducts(manufacturerId, c.req.query('search')?.trim() || undefined),
    listBroadcastAudience(manufacturerId),
  ]);
  const badgeLabels = [...new Set(audience.map((a) => a.badgeLabel).filter((b): b is string => !!b))].sort();
  return sendData(c, { configured: isWhatsAppConfigured(), maxImages: MAX_BROADCAST_IMAGES, products, audience, badgeLabels });
});

const CreateBody = z.object({
  message: z.string().trim().min(1, 'Write a short collection message.').max(300, 'Keep the message under 300 characters.'),
  productIds: z.array(z.string().min(1)).min(1, 'Select at least 1 photo.').max(MAX_BROADCAST_IMAGES, `Select at most ${MAX_BROADCAST_IMAGES} photos.`),
  storeIds: z.array(z.string().min(1)).min(1, 'Select at least 1 customer.').max(500),
  audienceLabel: z.string().max(120).nullish(),
  confirmed: z.literal(true, { errorMap: () => ({ message: 'Confirm the preview before sending.' }) }),
});

manufacturerBroadcastRoutes.post('/broadcasts', jsonValidator(CreateBody), async (c) => {
  if (!isWhatsAppConfigured()) return sendError(c, 'upstream_failed', 'WhatsApp is not configured on the server.', 503);
  const manufacturerId = c.get('manufacturerId');
  const body = c.req.valid('json');
  if (new Set(body.productIds).size !== body.productIds.length) return sendError(c, 'validation_failed', 'Each photo can be selected once.', 400);

  const created = await createBroadcast(manufacturerId, body);
  if (!created.id) return sendError(c, 'validation_failed', created.error ?? 'Could not create broadcast.', 400);
  const broadcastId = created.id;

  // Send in the background so the request returns immediately; the page polls status.
  void runBroadcast(manufacturerId, broadcastId).catch((e) => console.warn('[broadcast] run failed:', e));
  return sendData(c, { id: broadcastId });
});

manufacturerBroadcastRoutes.get('/broadcasts', async (c) => sendData(c, await listBroadcasts(c.get('manufacturerId'))));

manufacturerBroadcastRoutes.get('/broadcasts/:id', async (c) => {
  const row = await getBroadcast(c.get('manufacturerId'), c.req.param('id'));
  if (!row) return sendError(c, 'not_found', 'Broadcast not found.', 404);
  return sendData(c, row);
});

manufacturerBroadcastRoutes.post('/broadcasts/:id/retry', async (c) => {
  if (!isWhatsAppConfigured()) return sendError(c, 'upstream_failed', 'WhatsApp is not configured on the server.', 503);
  const manufacturerId = c.get('manufacturerId');
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as { recipientId?: unknown };
  const recipientId = typeof body.recipientId === 'string' ? body.recipientId : undefined;
  const row = await getBroadcast(manufacturerId, id);
  if (!row) return sendError(c, 'not_found', 'Broadcast not found.', 404);
  void runBroadcast(manufacturerId, id, { retryFailed: true, recipientId }).catch((e) => console.warn('[broadcast] retry failed:', e));
  return sendData(c, { ok: true });
});
