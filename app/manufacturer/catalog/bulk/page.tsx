'use client';

import { AlertCircle, CheckCircle2, Download, FileSpreadsheet, FlaskConical, ImagePlus, Loader2, Upload } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { apiPost, useApi } from '@/hooks/use-api';
import { useTaxonomy } from '@/hooks/use-taxonomy';
import {
  BULK_COLUMNS,
  MAX_BULK_ROWS,
  MAX_PHOTO_BYTES,
  PHOTO_EXTENSIONS,
  buildTemplateCsv,
  matchKey,
  photoExtension,
  toRawRow,
  validateRow,
  type BulkRowValue,
  type RawRow,
} from '@/lib/bulk-upload-rows';
import { uploadToObjectStorage } from '@/lib/upload-client';

// The demo-data button only exists in `pnpm dev` — it is compiled out of the
// production build, so real users never see it.
const SHOW_DEMO = process.env.NODE_ENV !== 'production';
const UPLOAD_CONCURRENCY = 4;

type BatchSummary = {
  id: string;
  fileName: string | null;
  totalItems: number;
  skipAi: boolean;
  createdAt: string;
  counts: { QUEUED: number; PROCESSING: number; DONE: number; FAILED: number };
};

type PreviewRow = {
  rowNumber: number; // line number in the spreadsheet (header = 1)
  raw: RawRow;
  photo: File | null;
  errors: string[];
  value: BulkRowValue | null;
};

function downloadText(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function DropZone(props: {
  accept: string;
  multiple?: boolean;
  onFiles: (files: File[]) => void;
  icon: ReactNode;
  title: string;
  hint: string;
}) {
  const [over, setOver] = useState(false);
  const onDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setOver(false);
    props.onFiles(Array.from(e.dataTransfer.files));
  };
  return (
    <label
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      className={`flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors ${
        over ? 'border-[#c9a84c] bg-[#c9a84c]/10' : 'border-border hover:border-[#c9a84c]/60 hover:bg-muted/40'
      }`}
    >
      <span className="text-[#c9a84c]">{props.icon}</span>
      <span className="text-sm font-medium">{props.title}</span>
      <span className="text-xs text-muted-foreground">{props.hint}</span>
      <input
        type="file"
        className="sr-only"
        accept={props.accept}
        multiple={props.multiple}
        onChange={(e) => {
          props.onFiles(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
    </label>
  );
}

function Thumb({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  // eslint-disable-next-line @next/next/no-img-element -- local blob preview, next/image can't optimise it
  return url ? <img src={url} alt="" className="h-12 w-12 rounded border bg-white object-contain" /> : <div className="h-12 w-12 rounded border bg-muted" />;
}

// Placeholder photos drawn on a canvas — dev-only, for testing the flow without real files.
async function makeDemoPhoto(label: string): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 640;
  const ctx = canvas.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 640, 640);
  g.addColorStop(0, '#f3e7c4');
  g.addColorStop(1, '#c9a84c');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 640, 640);
  ctx.strokeStyle = '#17120b';
  ctx.lineWidth = 36;
  ctx.beginPath();
  ctx.arc(320, 300, 150, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#17120b';
  ctx.font = 'bold 44px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(label, 320, 560);
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), 'image/jpeg', 0.9));
  return new File([blob], `${label}.jpg`, { type: 'image/jpeg' });
}

export default function BulkUploadPage() {
  const router = useRouter();
  const taxonomy = useTaxonomy('/api/manufacturer/taxonomy');
  const batches = useApi<BatchSummary[]>('/api/manufacturer/bulk-uploads', '/manufacturer/login');

  const [sheetName, setSheetName] = useState<string | null>(null);
  const [sheetRows, setSheetRows] = useState<RawRow[] | null>(null);
  const [photos, setPhotos] = useState<File[]>([]);
  const [skipAi, setSkipAi] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);

  const [phase, setPhase] = useState<'idle' | 'uploading' | 'saving'>('idle');
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [uploadError, setUploadError] = useState<string | null>(null);
  // sku(lowercase) -> S3 key, kept across retries so finished photos aren't re-sent.
  const uploaded = useRef(new Map<string, string>());

  function resetUploadState() {
    uploaded.current = new Map();
    setUploadError(null);
  }

  async function readSheet(files: File[]) {
    const file = files[0];
    if (!file) return;
    setSheetError(null);
    resetUploadState();
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const records = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '', raw: false });
      const parsed = records
        .map(toRawRow)
        .filter((r) => Object.values(r).some((v) => v && v.length > 0));
      if (parsed.length === 0 || !parsed.some((r) => 'sku' in r)) {
        setSheetRows(null);
        setSheetName(null);
        setSheetError('Could not find the columns. Please start from the template (it must have a SKU column).');
        return;
      }
      if (parsed.length > MAX_BULK_ROWS) {
        setSheetRows(null);
        setSheetName(null);
        setSheetError(`This sheet has ${parsed.length} rows. A batch can hold at most ${MAX_BULK_ROWS}; please split it.`);
        return;
      }
      setSheetRows(parsed);
      setSheetName(file.name);
    } catch {
      setSheetRows(null);
      setSheetName(null);
      setSheetError('Could not read this file. Use the CSV template or an .xlsx file.');
    }
  }

  function addPhotos(files: File[]) {
    const images = files.filter((f) => f.type.startsWith('image/') || PHOTO_EXTENSIONS.includes(photoExtension(f.name)));
    if (images.length === 0) return;
    resetUploadState();
    setPhotos((prev) => {
      const byName = new Map(prev.map((f) => [f.name.toLowerCase(), f]));
      for (const f of images) byName.set(f.name.toLowerCase(), f);
      return Array.from(byName.values());
    });
  }

  async function loadDemo() {
    resetUploadState();
    const cat = taxonomy.categories[0] ?? 'Bangles';
    const sub1 = taxonomy.subCategories1For(cat)[0] ?? '';
    const sub2 = sub1 ? taxonomy.subCategories2For(cat, sub1)[0] ?? '' : '';
    const purity = taxonomy.purities[0] ?? '';
    const base = { category: cat, subCategory: sub1, subCategory2: sub2, purity, karigarCode: 'DEMO-K1' };
    setSheetRows([
      { ...base, sku: 'DEMO-001', grossWeight: '12.500', netWeight: '12.100', pieces: '1' },
      { ...base, sku: 'DEMO-002', grossWeight: '8.250', pieces: '2' },
      { ...base, sku: 'DEMO-003', grossWeight: '20.000', netWeight: '19.400' },
      { ...base, sku: 'DEMO-004', grossWeight: '5.125' },
      // Deliberate mistakes, so the preview shows what an error looks like:
      { ...base, sku: 'DEMO-BAD', category: 'Not A Real Category', grossWeight: '10' },
      { ...base, sku: 'DEMO-NOPHOTO', grossWeight: '7.5' },
    ]);
    setSheetName('demo-data.csv');
    setSheetError(null);
    setPhotos(await Promise.all(['DEMO-001', 'DEMO-002', 'DEMO-003', 'DEMO-004', 'DEMO-BAD', 'DEMO-EXTRA'].map(makeDemoPhoto)));
  }

  const rows: PreviewRow[] = useMemo(() => {
    if (!sheetRows || !taxonomy.loaded) return [];
    const photoByKey = new Map(photos.map((f) => [matchKey(f.name), f]));
    const skuCount = new Map<string, number>();
    for (const r of sheetRows) {
      const k = matchKey(r.sku ?? '');
      if (k) skuCount.set(k, (skuCount.get(k) ?? 0) + 1);
    }
    return sheetRows.map((raw, i) => {
      const result = validateRow(raw, taxonomy);
      const errors = result.ok ? [] : [...result.errors];
      const key = matchKey(raw.sku ?? '');
      const photo = key ? photoByKey.get(key) ?? null : null;
      if (key && (skuCount.get(key) ?? 0) > 1) errors.push('SKU is repeated in the sheet');
      if (key && !photo) errors.push('No photo with this name');
      if (photo && !PHOTO_EXTENSIONS.includes(photoExtension(photo.name))) errors.push('Photo must be JPG, PNG, WebP or AVIF');
      if (photo && photo.size > MAX_PHOTO_BYTES) errors.push('Photo is larger than 10 MB');
      return { rowNumber: i + 2, raw, photo, errors, value: result.ok ? result.value : null };
    });
  }, [sheetRows, photos, taxonomy]);

  const unmatchedPhotos = useMemo(() => {
    const keys = new Set((sheetRows ?? []).map((r) => matchKey(r.sku ?? '')));
    return photos.filter((f) => !keys.has(matchKey(f.name)));
  }, [sheetRows, photos]);

  const good = rows.filter((r) => r.errors.length === 0 && r.value && r.photo);
  const bad = rows.length - good.length;
  const busy = phase !== 'idle';

  async function startUpload() {
    if (good.length === 0 || busy) return;
    setUploadError(null);
    setPhase('uploading');

    const todo = good.filter((r) => !uploaded.current.has(r.value!.sku.toLowerCase()));
    setProgress({ done: good.length - todo.length, total: good.length });

    const failed: string[] = [];
    let next = 0;
    async function worker() {
      while (next < todo.length) {
        const r = todo[next++];
        try {
          const res = await uploadToObjectStorage('/api/manufacturer/bulk-uploads/sign', r.photo!);
          uploaded.current.set(r.value!.sku.toLowerCase(), res.publicId);
        } catch {
          failed.push(r.value!.sku);
        }
        setProgress((p) => ({ ...p, done: p.done + 1 }));
      }
    }
    await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, todo.length) }, worker));

    if (failed.length > 0) {
      setPhase('idle');
      setUploadError(`${failed.length} photo(s) failed to upload (${failed.slice(0, 5).join(', ')}${failed.length > 5 ? '…' : ''}). Press the button again to retry only those.`);
      return;
    }

    setPhase('saving');
    try {
      const created = (await apiPost('/api/manufacturer/bulk-uploads', {
        fileName: sheetName,
        skipAi,
        items: good.map((r) => ({
          rowNumber: r.rowNumber,
          row: r.raw,
          rawImageKey: uploaded.current.get(r.value!.sku.toLowerCase()),
        })),
      })) as { id: string };
      router.push(`/manufacturer/catalog/bulk/${created.id}`);
    } catch (e) {
      setPhase('idle');
      setUploadError(e instanceof Error ? e.message : 'Could not save the batch');
    }
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6">
      <div>
        <Link href="/manufacturer/catalog" className="text-xs text-muted-foreground hover:underline">← Catalogue</Link>
        <h1 className="mt-1 text-2xl font-semibold">Bulk Upload</h1>
        <p className="text-sm text-muted-foreground">
          Upload one sheet and many photos. We save everything and process the designs in the background — you can close this page.
        </p>
      </div>

      {/* Step 1 — template */}
      <section className="rounded-xl border bg-card p-5">
        <h2 className="text-sm font-semibold">1. Download the template</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          One row per design. The <b>SKU</b> must match the photo file name (SKU <code>R101</code> → photo <code>R101.jpg</code>).
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!taxonomy.loaded}
            onClick={() => downloadText('bulk-catalogue-template.csv', buildTemplateCsv(taxonomy))}
          >
            <Download className="mr-1.5 h-4 w-4" /> Template (CSV)
          </Button>
          {SHOW_DEMO && (
            <Button variant="outline" size="sm" disabled={!taxonomy.loaded || busy} onClick={() => void loadDemo()}>
              <FlaskConical className="mr-1.5 h-4 w-4" /> Load demo data (dev only)
            </Button>
          )}
        </div>
        <ul className="mt-3 grid gap-x-6 gap-y-1 text-xs text-muted-foreground sm:grid-cols-2">
          {BULK_COLUMNS.map((c) => (
            <li key={c.key}>
              <b className="text-foreground">{c.header}</b>
              {c.required ? <span className="text-red-600"> *</span> : <span> (optional)</span>} — {c.note}
            </li>
          ))}
        </ul>
      </section>

      {/* Step 2 + 3 — files */}
      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-xl border bg-card p-5">
          <h2 className="mb-3 text-sm font-semibold">2. Upload the sheet</h2>
          <DropZone
            accept=".csv,.xlsx,.xls"
            onFiles={(f) => void readSheet(f)}
            icon={<FileSpreadsheet className="h-7 w-7" />}
            title={sheetName ?? 'Drop the CSV / Excel here, or click'}
            hint={sheetRows ? `${sheetRows.length} rows read` : '.csv or .xlsx'}
          />
          {sheetError && <p className="mt-2 flex items-start gap-1.5 text-xs text-red-600"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{sheetError}</p>}
        </section>
        <section className="rounded-xl border bg-card p-5">
          <h2 className="mb-3 text-sm font-semibold">3. Upload the photos</h2>
          <DropZone
            accept="image/*"
            multiple
            onFiles={addPhotos}
            icon={<ImagePlus className="h-7 w-7" />}
            title={photos.length ? `${photos.length} photos selected` : 'Drop photos here, or click'}
            hint="JPG / PNG / WebP · max 10 MB each · select many at once"
          />
          {photos.length > 0 && (
            <button type="button" className="mt-2 text-xs text-muted-foreground underline" onClick={() => { setPhotos([]); resetUploadState(); }}>
              Clear photos
            </button>
          )}
        </section>
      </div>

      {/* Preview */}
      {sheetRows && (
        <section className="rounded-xl border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-3">
            <h2 className="text-sm font-semibold">Preview</h2>
            <div className="flex gap-3 text-xs">
              <span className="text-green-700">{good.length} ready</span>
              <span className={bad ? 'text-red-600' : 'text-muted-foreground'}>{bad} with problems</span>
              {unmatchedPhotos.length > 0 && <span className="text-amber-700">{unmatchedPhotos.length} photo(s) not in the sheet</span>}
            </div>
          </div>
          {!taxonomy.loaded ? (
            <div className="flex items-center gap-2 p-5 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading your categories…</div>
          ) : (
            <div className="max-h-[28rem] overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-muted/80 text-muted-foreground backdrop-blur">
                  <tr>
                    <th className="px-3 py-2">Row</th>
                    <th className="px-3 py-2">Photo</th>
                    <th className="px-3 py-2">SKU</th>
                    <th className="px-3 py-2">Category</th>
                    <th className="px-3 py-2">Gross</th>
                    <th className="px-3 py-2">Karigar</th>
                    <th className="px-3 py-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.rowNumber} className={`border-t align-top ${r.errors.length ? 'bg-red-50/60' : ''}`}>
                      <td className="px-3 py-2 text-muted-foreground">{r.rowNumber}</td>
                      <td className="px-3 py-2">{r.photo ? <Thumb file={r.photo} /> : <div className="grid h-12 w-12 place-items-center rounded border border-dashed text-[10px] text-muted-foreground">none</div>}</td>
                      <td className="px-3 py-2 font-medium">{r.raw.sku || '—'}</td>
                      <td className="px-3 py-2">{[r.raw.category, r.raw.subCategory, r.raw.subCategory2].filter(Boolean).join(' › ') || '—'}</td>
                      <td className="px-3 py-2">{r.raw.grossWeight || '—'}</td>
                      <td className="px-3 py-2">{r.raw.karigarCode || '—'}</td>
                      <td className="px-3 py-2">
                        {r.errors.length === 0 ? (
                          <span className="inline-flex items-center gap-1 text-green-700"><CheckCircle2 className="h-3.5 w-3.5" /> Ready</span>
                        ) : (
                          <ul className="space-y-0.5 text-red-600">{r.errors.map((e) => <li key={e}>• {e}</li>)}</ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {unmatchedPhotos.length > 0 && (
            <p className="border-t px-5 py-2 text-xs text-amber-700">
              Not in the sheet (ignored): {unmatchedPhotos.slice(0, 8).map((f) => f.name).join(', ')}{unmatchedPhotos.length > 8 ? '…' : ''}
            </p>
          )}

          <div className="space-y-3 border-t px-5 py-4">
            <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" className="mt-0.5" checked={skipAi} onChange={(e) => setSkipAi(e.target.checked)} disabled={busy} />
              <span>
                <b>Skip AI cleanup (test mode)</b>
                <span className="block text-muted-foreground">Designs will use the raw photo as-is. Use this to test the flow without AI cost.</span>
              </span>
            </label>
            {uploadError && <p className="flex items-start gap-1.5 text-xs text-red-600"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{uploadError}</p>}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                className="metal-sheen font-semibold text-[#17120b]"
                disabled={good.length === 0 || busy}
                onClick={() => void startUpload()}
              >
                {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Upload className="mr-1.5 h-4 w-4" />}
                {phase === 'uploading' ? `Uploading photos ${progress.done}/${progress.total}…` : phase === 'saving' ? 'Saving batch…' : `Upload ${good.length} design${good.length === 1 ? '' : 's'}`}
              </Button>
              {bad > 0 && !busy && <span className="text-xs text-muted-foreground">{bad} row(s) with problems will be skipped.</span>}
            </div>
            {phase === 'uploading' && progress.total > 0 && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full bg-[#c9a84c] transition-all" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
              </div>
            )}
          </div>
        </section>
      )}

      {/* Recent batches */}
      <section className="rounded-xl border bg-card">
        <h2 className="border-b px-5 py-3 text-sm font-semibold">Recent uploads</h2>
        {batches.loading && !batches.data ? (
          <div className="p-5 text-sm text-muted-foreground">Loading…</div>
        ) : !batches.data || batches.data.length === 0 ? (
          <div className="p-5 text-sm text-muted-foreground">No bulk uploads yet.</div>
        ) : (
          <ul className="divide-y">
            {batches.data.map((b) => (
              <li key={b.id}>
                <Link href={`/manufacturer/catalog/bulk/${b.id}`} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm hover:bg-muted/40">
                  <span>
                    <span className="font-medium">{b.fileName ?? 'Batch'}</span>
                    <span className="ml-2 text-xs text-muted-foreground">{new Date(b.createdAt).toLocaleString()}</span>
                  </span>
                  <span className="flex gap-3 text-xs">
                    <span>{b.totalItems} designs</span>
                    <span className="text-muted-foreground">{b.counts.QUEUED} queued</span>
                    <span className="text-green-700">{b.counts.DONE} done</span>
                    <span className={b.counts.FAILED ? 'text-red-600' : 'text-muted-foreground'}>{b.counts.FAILED} failed</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
