/**
 * Creates the 5 new-stock broadcast templates on the WhatsApp Business Account:
 *   <prefix>_1        MARKETING, image header
 *   <prefix>_2 .. _5  MARKETING, media carousel with 2..5 cards
 * (Meta fixes the card count per template, so there is one per photo count.)
 *
 * DRY RUN by default: prints the payloads and touches nothing. Submitting
 * creates real templates on the live WhatsApp account (sent to Meta review):
 *
 *   pnpm whatsapp:stock-templates ./sample.jpg            # preview payloads
 *   pnpm whatsapp:stock-templates ./sample.jpg --submit   # really create
 *
 * Needs in .env: WHATSAPP_ACCESS_TOKEN, WHATSAPP_BUSINESS_ACCOUNT_ID,
 * WHATSAPP_APP_ID (Meta app dashboard -> Settings -> Basic; used for the
 * resumable upload of the sample image Meta requires on image headers).
 * The sample image is review-only — recipients never see it.
 */
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';

const env = process.env;
const prefix = env.WHATSAPP_TEMPLATE_NEW_STOCK_PREFIX ?? 'jf_new_stock';
const version = env.WHATSAPP_API_VERSION ?? 'v21.0';
const language = env.WHATSAPP_TEMPLATE_LANGUAGE ?? 'en';
const submit = process.argv.includes('--submit');
const fromCount = Number(process.argv.find((a) => a.startsWith('--from='))?.slice(7) ?? 1);
const samplePath = process.argv.slice(2).find((a) => !a.startsWith('--'));

// Meta rules: a variable can't start/end the text, and text must be long enough for its variables.
const BODY_TEXT =
  'Hello {{1}}, greetings from Jewel Factory! We have new jewellery designs in stock for you.\n\n{{2}}\n\nPlease have a look and let us know if you would like to place an order.';
const BODY_EXAMPLE = ['Rahul', 'Our new Antique Bangles collection has just arrived.'];

function payloads(handle: string) {
  const header = { type: 'HEADER', format: 'IMAGE', example: { header_handle: [handle] } };
  const body = { type: 'BODY', text: BODY_TEXT, example: { body_text: [BODY_EXAMPLE] } };
  const list: unknown[] = [{ name: `${prefix}_1`, language, category: 'MARKETING', components: [header, body] }];
  for (let n = 2; n <= 5; n++) {
    list.push({
      name: `${prefix}_${n}`,
      language,
      category: 'MARKETING',
      components: [
        body,
        {
          type: 'CAROUSEL',
          cards: Array.from({ length: n }, () => ({
            components: [
              header,
              { type: 'BODY', text: 'Design number {{1}} from our new collection', example: { body_text: [['JF-0001']] } },
              // Meta requires at least one button on every carousel card.
              { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Interested' }] },
            ],
          })),
        },
      ],
    });
  }
  return list;
}

async function uploadSample(token: string, appId: string, file: string): Promise<string> {
  const bytes = readFileSync(file);
  const type = extname(file).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
  const start = await fetch(
    `https://graph.facebook.com/${version}/${appId}/uploads?file_name=${encodeURIComponent(basename(file))}&file_length=${bytes.length}&file_type=${encodeURIComponent(type)}`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
  );
  const { id } = (await start.json()) as { id?: string };
  if (!id) throw new Error('upload session failed');
  const up = await fetch(`https://graph.facebook.com/${version}/${id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token}`, file_offset: '0', 'Content-Type': type },
    body: bytes,
  });
  const { h } = (await up.json()) as { h?: string };
  if (!h) throw new Error('sample upload failed');
  return h;
}

async function main() {
  if (!submit) {
    console.log(`DRY RUN (add --submit to create). Templates: ${prefix}_1 .. ${prefix}_5, language "${language}"\n`);
    console.log(JSON.stringify(payloads('<uploaded-sample-handle>'), null, 2));
    return;
  }
  const token = env.WHATSAPP_ACCESS_TOKEN;
  const waba = env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  const appId = env.WHATSAPP_APP_ID;
  if (!token || !waba || !appId || !samplePath) {
    throw new Error('Need WHATSAPP_ACCESS_TOKEN, WHATSAPP_BUSINESS_ACCOUNT_ID, WHATSAPP_APP_ID and a sample image path.');
  }
  const handle = await uploadSample(token, appId, samplePath);
  for (const t of (payloads(handle) as Array<{ name: string }>).filter((x) => Number(x.name.split('_').pop()) >= fromCount)) {
    const res = await fetch(`https://graph.facebook.com/${version}/${waba}/message_templates`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(t),
    });
    const json = (await res.json()) as { id?: string; status?: string; error?: { message?: string; error_user_msg?: string } };
    console.log(res.ok ? `OK   ${t.name} -> ${json.status ?? 'submitted'} (${json.id})` : `FAIL ${t.name}: ${json.error?.error_user_msg ?? json.error?.message}`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
