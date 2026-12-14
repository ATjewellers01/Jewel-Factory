/**
 * Bulk catalogue upload — sheet columns + row validation.
 *
 * Pure (no server/browser imports) so the SAME rules run twice: in the browser
 * for the preview table, and again on the server when the batch is created
 * (the browser is never trusted).
 */

export const MAX_BULK_ROWS = 500;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // matches lib/storage.ts MAX_BYTES
export const PHOTO_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'avif'];

export type BulkColumnKey =
  | 'sku'
  | 'category'
  | 'subCategory'
  | 'subCategory2'
  | 'purity'
  | 'grossWeight'
  | 'netWeight'
  | 'pieces'
  | 'size'
  | 'karigarCode'
  | 'expectedDate';

export const BULK_COLUMNS: { key: BulkColumnKey; header: string; required: boolean; note: string }[] = [
  { key: 'sku', header: 'SKU', required: true, note: 'Must match the photo file name (SKU1.jpg → SKU1)' },
  { key: 'category', header: 'Category', required: true, note: 'Must exist in your catalogue taxonomy' },
  { key: 'subCategory', header: 'Sub Category 1', required: false, note: 'Must belong to the Category' },
  { key: 'subCategory2', header: 'Sub Category 2', required: false, note: 'Must belong to Sub Category 1' },
  { key: 'purity', header: 'Purity', required: false, note: 'Must exist in your Purity list' },
  { key: 'grossWeight', header: 'Gross Weight (gm)', required: true, note: 'Max 3 decimals' },
  { key: 'netWeight', header: 'Net Weight (gm)', required: false, note: 'Max 3 decimals, not above Gross' },
  { key: 'pieces', header: 'Pieces', required: false, note: 'Whole number, default 1' },
  { key: 'size', header: 'Size', required: false, note: 'Bangles only, e.g. 2.6' },
  { key: 'karigarCode', header: 'Karigar Code', required: true, note: 'Internal only' },
  { key: 'expectedDate', header: 'Estimated Order Time', required: false, note: 'Free text, e.g. 7 days' },
];

// Header text -> column key. Compared after stripping everything but a-z0-9,
// so "Gross Weight (gm)", "gross_weight" and "GROSSWEIGHT" all map the same.
const HEADER_ALIASES: Record<string, BulkColumnKey> = {
  sku: 'sku', designsku: 'sku', skucode: 'sku', photoname: 'sku', imagename: 'sku',
  category: 'category',
  subcategory: 'subCategory', subcategory1: 'subCategory', subcat1: 'subCategory',
  subcategory2: 'subCategory2', subcat2: 'subCategory2', type: 'subCategory2',
  purity: 'purity', melting: 'purity',
  grossweight: 'grossWeight', grossweightgm: 'grossWeight', grossweightg: 'grossWeight', gross: 'grossWeight',
  netweight: 'netWeight', netweightgm: 'netWeight', netweightg: 'netWeight', net: 'netWeight',
  pieces: 'pieces', pcs: 'pieces', piece: 'pieces',
  size: 'size',
  karigarcode: 'karigarCode', karigar: 'karigarCode',
  expecteddate: 'expectedDate', estimatedordertime: 'expectedDate', estimatedtime: 'expectedDate',
};

export function normalizeHeader(header: string): BulkColumnKey | null {
  return HEADER_ALIASES[header.toLowerCase().replace(/[^a-z0-9]/g, '')] ?? null;
}

/** One sheet row, keyed by canonical column, every value a trimmed string. */
export type RawRow = Partial<Record<BulkColumnKey, string>>;

/** Turns a parsed sheet record ({ 'Gross Weight (gm)': 12.5, … }) into a RawRow. */
export function toRawRow(record: Record<string, unknown>): RawRow {
  const out: RawRow = {};
  for (const [header, value] of Object.entries(record)) {
    const key = normalizeHeader(header);
    if (!key || value === null || value === undefined) continue;
    out[key] = String(value).trim();
  }
  return out;
}

/** Validated, canonical design fields stored on a queue item. */
export type BulkRowValue = {
  sku: string;
  category: string;
  subCategory: string | null;
  subCategory2: string | null;
  purity: string | null;
  grossWeightGrams: number;
  netWeightGrams: number | null;
  pieces: number;
  size: string | null;
  karigarCode: string;
  expectedDate: string | null;
};

export type TaxonomyLike = {
  categories: string[];
  purities: string[];
  subCategories1For: (category: string | null | undefined) => string[];
  subCategories2For: (category: string | null | undefined, subCategory1: string | null | undefined) => string[];
};

export type RowResult = { ok: true; value: BulkRowValue } | { ok: false; errors: string[] };

/** Key used to match a sheet SKU to a photo file name (case-insensitive, no extension). */
export function matchKey(nameOrSku: string): string {
  return nameOrSku.trim().replace(/\.[a-z0-9]+$/i, '').toLowerCase();
}

export function photoExtension(fileName: string): string {
  return (fileName.split('.').pop() ?? '').toLowerCase();
}

function pick(list: string[], value: string): string | undefined {
  const v = value.trim().toLowerCase();
  return list.find((x) => x.toLowerCase() === v);
}

function parseWeight(text: string, label: string, errors: string[]): number | null {
  if (!/^\d+(\.\d+)?$/.test(text)) {
    errors.push(`${label} must be a number (e.g. 12.5)`);
    return null;
  }
  const n = Math.round(Number(text) * 1000) / 1000;
  if (!(n > 0)) {
    errors.push(`${label} must be greater than 0`);
    return null;
  }
  return n;
}

export function validateRow(raw: RawRow, tax: TaxonomyLike): RowResult {
  const errors: string[] = [];
  const get = (k: BulkColumnKey) => (raw[k] ?? '').trim();

  const sku = get('sku');
  if (!sku) errors.push('SKU is missing');
  else if (/[\\/]/.test(sku)) errors.push('SKU cannot contain / or \\');

  let category = get('category');
  if (!category) errors.push('Category is missing');
  else {
    const c = pick(tax.categories, category);
    if (!c) errors.push(`Category "${category}" is not in your catalogue`);
    else category = c;
  }

  let subCategory: string | null = get('subCategory') || null;
  if (subCategory) {
    const s = pick(tax.subCategories1For(category), subCategory);
    if (!s) errors.push(`Sub Category 1 "${subCategory}" is not under ${category || 'this category'}`);
    else subCategory = s;
  }

  let subCategory2: string | null = get('subCategory2') || null;
  if (subCategory2) {
    if (!subCategory) errors.push('Sub Category 2 needs Sub Category 1');
    else {
      const s = pick(tax.subCategories2For(category, subCategory), subCategory2);
      if (!s) errors.push(`Sub Category 2 "${subCategory2}" is not under ${subCategory}`);
      else subCategory2 = s;
    }
  }

  let purity: string | null = get('purity') || null;
  if (purity) {
    const p = pick(tax.purities, purity);
    if (!p) errors.push(`Purity "${purity}" is not in your Purity list`);
    else purity = p;
  }

  const gross = get('grossWeight') ? parseWeight(get('grossWeight'), 'Gross Weight', errors) : (errors.push('Gross Weight is missing'), null);
  const net = get('netWeight') ? parseWeight(get('netWeight'), 'Net Weight', errors) : null;
  if (gross !== null && net !== null && net > gross) errors.push('Net Weight cannot be more than Gross Weight');

  let pieces = 1;
  if (get('pieces')) {
    if (!/^\d+$/.test(get('pieces')) || Number(get('pieces')) < 1) errors.push('Pieces must be a whole number, 1 or more');
    else pieces = Number(get('pieces'));
  }

  const size = get('size') || null;
  if (size && size.length > 40) errors.push('Size is too long (max 40 characters)');

  const karigarCode = get('karigarCode');
  if (!karigarCode) errors.push('Karigar Code is missing');

  if (errors.length > 0 || gross === null) return { ok: false, errors };

  return {
    ok: true,
    value: {
      sku,
      category,
      subCategory,
      subCategory2,
      purity,
      grossWeightGrams: gross,
      netWeightGrams: net,
      pieces,
      size,
      karigarCode,
      expectedDate: get('expectedDate') || null,
    },
  };
}

function csvCell(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Template CSV: header row + two example rows built from the manufacturer's own taxonomy. */
export function buildTemplateCsv(tax: TaxonomyLike): string {
  const header = BULK_COLUMNS.map((c) => c.header);
  const cat = tax.categories[0] ?? 'Bangles';
  const sub1 = tax.subCategories1For(cat)[0] ?? '';
  const sub2 = sub1 ? tax.subCategories2For(cat, sub1)[0] ?? '' : '';
  const purity = tax.purities[0] ?? '';
  const rows = [
    ['SKU1', cat, sub1, sub2, purity, '12.500', '12.100', '1', '', 'K-101', '7 days'],
    ['SKU2', cat, sub1, sub2, purity, '8.250', '', '2', '', 'K-102', ''],
  ];
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}
