import { getServerEnv } from '@/lib/env';

/**
 * WhatsApp Cloud API (Meta) — business-initiated template messages.
 *
 * Mirrors lib/email.ts: every send is best-effort and NEVER throws, so an
 * approval or order is never blocked or failed by WhatsApp being down,
 * unconfigured, or a template not yet approved. Outcomes are logged as
 * `[whatsapp] sent …` / `[whatsapp] send FAILED: …` so container logs show
 * the real reason.
 *
 * Nothing here hardcodes a phone number: the sender is whatever
 * WHATSAPP_PHONE_NUMBER_ID points at, and outside production every message
 * is redirected to WHATSAPP_TEST_RECIPIENT (see resolveRecipient).
 */

const REQUEST_TIMEOUT_MS = 20_000;

type WhatsAppConfig = { token: string; phoneNumberId: string; apiVersion: string; language: string };

function getConfig(): WhatsAppConfig | null {
  const env = getServerEnv();
  if (!env.WHATSAPP_ACCESS_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) return null;
  return {
    token: env.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: env.WHATSAPP_API_VERSION,
    language: env.WHATSAPP_TEMPLATE_LANGUAGE,
  };
}

export function isWhatsAppConfigured(): boolean {
  return getConfig() !== null;
}

/**
 * Normalizes a stored mobile number to WhatsApp's digits-only international
 * form. A bare 10-digit number is treated as Indian (every registration
 * collects a 10-digit Indian mobile). Returns null when it can't be a number.
 */
export function toWhatsAppNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  if (/^0[6-9]\d{9}$/.test(digits)) return `91${digits.slice(1)}`;
  if (/^\d{11,15}$/.test(digits)) return digits;
  return null;
}

/** Last 4 digits only — full numbers never go into logs. */
function mask(number: string): string {
  return `***${number.slice(-4)}`;
}

function resolveRecipient(raw: string | null | undefined): string | null {
  // Whenever a test recipient is configured, EVERY message is forced to it and
  // the real recipient is ignored. This machine's .env is a copy of production
  // (NODE_ENV=production, real retailer numbers in the DB), so the redirect
  // must not depend on NODE_ENV — a test number set here is an explicit
  // "send everything to me" switch. Production leaves WHATSAPP_TEST_RECIPIENT
  // unset, so real recipients get their messages.
  const test = toWhatsAppNumber(getServerEnv().WHATSAPP_TEST_RECIPIENT);
  if (test) return test;
  return toWhatsAppNumber(raw);
}

/** Template text parameters can't contain newlines/tabs or long runs of spaces. */
function cleanParam(value: string | number | null | undefined): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text || '-';
}

async function graphRequest(cfg: WhatsAppConfig, path: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(`https://graph.facebook.com/${cfg.apiVersion}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${cfg.token}`, ...init.headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } };
  if (!res.ok || json.error) {
    throw new Error(`${res.status} ${json.error?.message ?? 'request failed'}${json.error?.code ? ` (code ${json.error.code})` : ''}`);
  }
  return json;
}

/** Uploads a PDF to WhatsApp's own media store; the returned id is valid ~30 days. */
async function uploadDocument(cfg: WhatsAppConfig, pdf: Uint8Array, filename: string): Promise<string> {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'application/pdf');
  form.append('file', new Blob([pdf as BlobPart], { type: 'application/pdf' }), filename);
  const json = (await graphRequest(cfg, `${cfg.phoneNumberId}/media`, { method: 'POST', body: form })) as { id?: string };
  if (!json.id) throw new Error('media upload returned no id');
  return json.id;
}

async function sendTemplate(opts: {
  label: string;
  to: string | null | undefined;
  template: string;
  bodyParams: Array<string | number | null | undefined>;
  document?: { pdf: Uint8Array; filename: string };
}): Promise<boolean> {
  try {
    const cfg = getConfig();
    if (!cfg) return false;
    const to = resolveRecipient(opts.to);
    if (!to) {
      if (getServerEnv().NODE_ENV === 'production') console.warn(`[whatsapp] ${opts.label}: no valid mobile number, not sent`);
      return false;
    }

    const components: unknown[] = [];
    if (opts.document) {
      const mediaId = await uploadDocument(cfg, opts.document.pdf, opts.document.filename);
      components.push({
        type: 'header',
        parameters: [{ type: 'document', document: { id: mediaId, filename: opts.document.filename } }],
      });
    }
    components.push({
      type: 'body',
      parameters: opts.bodyParams.map((p) => ({ type: 'text', text: cleanParam(p) })),
    });

    await graphRequest(cfg, `${cfg.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: { name: opts.template, language: { code: cfg.language }, components },
      }),
    });
    console.info(`[whatsapp] sent ${opts.label} to ${mask(to)}`);
    return true;
  } catch (e) {
    console.warn(`[whatsapp] send FAILED (${opts.label}): ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** jf_order_approved_2 — {{1}} name, {{2}} order no., {{3}} expected delivery. */
export function sendOrderApprovedWhatsApp(opts: {
  to: string | null | undefined;
  name: string;
  orderNumber: string;
  expectedDelivery: string;
}): Promise<boolean> {
  return sendTemplate({
    label: `order-approved ${opts.orderNumber}`,
    to: opts.to,
    template: getServerEnv().WHATSAPP_TEMPLATE_ORDER_APPROVED,
    bodyParams: [opts.name, opts.orderNumber, opts.expectedDelivery],
  });
}

/** jf_account_approved_v4 — {{1}} person name. Login details are NOT in the template. */
export function sendAccountApprovedWhatsApp(opts: {
  to: string | null | undefined;
  name: string;
}): Promise<boolean> {
  return sendTemplate({
    label: 'account-approved',
    to: opts.to,
    template: getServerEnv().WHATSAPP_TEMPLATE_ACCOUNT_APPROVED,
    bodyParams: [opts.name],
  });
}

/**
 * jf_order_placed — {{1}} name, {{2}} order no., {{3}} designs,
 * {{4}} total qty, {{5}} expected delivery. The order PDF rides in a document
 * header ONLY when a Document-header template is in use (WHATSAPP_ORDER_PDF);
 * otherwise it's a text-only confirmation, since the approved template has no
 * header and attaching a document to it would be rejected by Meta.
 */
export function sendOrderPlacedWhatsApp(opts: {
  to: string | null | undefined;
  name: string;
  orderNumber: string;
  designs: number;
  totalQuantity: number;
  expectedDelivery: string;
  pdf?: Uint8Array;
}): Promise<boolean> {
  return sendTemplate({
    label: `order-placed ${opts.orderNumber}`,
    to: opts.to,
    template: getServerEnv().WHATSAPP_TEMPLATE_ORDER_PLACED,
    bodyParams: [opts.name, opts.orderNumber, opts.designs, opts.totalQuantity, opts.expectedDelivery],
    document: opts.pdf ? { pdf: opts.pdf, filename: `${opts.orderNumber}.pdf` } : undefined,
  });
}

export type StockBroadcastImage = { url: string; designNumber: string };
export type BroadcastSendResult = { ok: true; messageId: string | null } | { ok: false; error: string };

export const MAX_BROADCAST_IMAGES = 5;

/** Template for n photos: `<prefix>_1` (single header) or `<prefix>_2`..`_5` (carousel). */
export function stockTemplateName(imageCount: number): string {
  return `${getServerEnv().WHATSAPP_TEMPLATE_NEW_STOCK_PREFIX}_${imageCount}`;
}

/**
 * New-stock broadcast — one marketing template message per recipient.
 * Body: {{1}} retailer name, {{2}} manufacturer's collection message.
 * 1 photo  -> image header; 2-5 photos -> media carousel, each card captioned
 * with its design number ({{1}} in the card body). Meta requires the card count
 * to equal the template's, hence one template per count.
 *
 * Unlike sendTemplate this reports the failure reason and Meta's message id,
 * because the broadcast UI shows per-recipient Sent/Failed and offers retry.
 * Still never throws.
 */
export async function sendStockBroadcastWhatsApp(opts: {
  to: string | null | undefined;
  name: string;
  message: string;
  images: StockBroadcastImage[];
}): Promise<BroadcastSendResult> {
  try {
    const cfg = getConfig();
    if (!cfg) return { ok: false, error: 'WhatsApp is not configured on the server.' };
    const count = opts.images.length;
    if (count < 1 || count > MAX_BROADCAST_IMAGES) return { ok: false, error: 'Select 1 to 5 photos.' };
    const to = resolveRecipient(opts.to);
    if (!to) return { ok: false, error: 'No valid WhatsApp mobile number on file.' };

    const body = {
      type: 'body',
      parameters: [cleanParam(opts.name), cleanParam(opts.message)].map((text) => ({ type: 'text', text })),
    };
    const components: unknown[] =
      count === 1
        ? [{ type: 'header', parameters: [{ type: 'image', image: { link: opts.images[0].url } }] }, body]
        : [
            body,
            {
              type: 'carousel',
              cards: opts.images.map((img, i) => ({
                card_index: i,
                components: [
                  { type: 'header', parameters: [{ type: 'image', image: { link: img.url } }] },
                  { type: 'body', parameters: [{ type: 'text', text: cleanParam(img.designNumber) }] },
                  // Every carousel card has an "Interested" quick-reply button (Meta requires a button).
                  { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `interested:${cleanParam(img.designNumber)}` }] },
                ],
              })),
            },
          ];

    const json = (await graphRequest(cfg, `${cfg.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: { name: stockTemplateName(count), language: { code: cfg.language }, components },
      }),
    })) as { messages?: Array<{ id?: string }> };
    console.info(`[whatsapp] sent stock-broadcast (${count} photo) to ${mask(to)}`);
    return { ok: true, messageId: json.messages?.[0]?.id ?? null };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.warn(`[whatsapp] send FAILED (stock-broadcast): ${error}`);
    return { ok: false, error: error.slice(0, 300) };
  }
}
