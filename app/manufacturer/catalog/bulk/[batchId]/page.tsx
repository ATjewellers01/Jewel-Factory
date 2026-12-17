'use client';

import { Loader2 } from 'lucide-react';
import Image from 'next/image';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import { apiPost, useApi } from '@/hooks/use-api';
import type { BulkRowValue } from '@/lib/bulk-upload-rows';

type Status = 'QUEUED' | 'PROCESSING' | 'DONE' | 'FAILED';
type Batch = {
  id: string;
  fileName: string | null;
  totalItems: number;
  skipAi: boolean;
  createdAt: string;
  counts: Record<Status, number>;
  items: {
    id: string;
    rowNumber: number;
    sku: string;
    data: BulkRowValue;
    rawImageUrl: string;
    status: Status;
    error: string | null;
    attempts: number;
    productId: string | null;
    designNumber: string | null;
    productStatus: 'DRAFT' | 'ACTIVE' | 'ARCHIVED' | null;
  }[];
};

const BADGE: Record<Status, string> = {
  QUEUED: 'bg-gray-100 text-gray-700',
  PROCESSING: 'bg-amber-100 text-amber-800',
  DONE: 'bg-green-100 text-green-800',
  FAILED: 'bg-red-100 text-red-700',
};

export default function BulkBatchPage() {
  const batchId = useParams().batchId as string;
  const { data, error, loading, reload } = useApi<Batch>(`/api/manufacturer/bulk-uploads/${batchId}`, '/manufacturer/login');
  const [filter, setFilter] = useState<'ALL' | Status>('ALL');
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function act(key: string, path: string, body?: unknown, done?: (r: Record<string, number>) => string) {
    setBusy(key); setActionError(null); setNotice(null);
    try {
      const r = (await apiPost(`/api/manufacturer/bulk-uploads/${batchId}/${path}`, body)) as Record<string, number> | null;
      if (done && r) setNotice(done(r));
      await reload();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(null);
    }
  }

  // Keep refreshing while anything is still waiting, so progress moves on its own.
  const active = !!data && (data.counts.QUEUED > 0 || data.counts.PROCESSING > 0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => void reload(), 5000);
    return () => clearInterval(t);
  }, [active, reload]);

  if (loading && !data) {
    return <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>;
  }
  if (error || !data) return <p className="text-sm text-red-600">{error ?? 'Batch not found'}</p>;

  const drafts = data.items.filter((i) => i.status === 'DONE' && i.productStatus === 'DRAFT').length;
  const shown = filter === 'ALL' ? data.items : data.items.filter((i) => i.status === filter);
  const finished = data.counts.DONE + data.counts.FAILED;
  const pct = data.totalItems ? Math.round((finished / data.totalItems) * 100) : 0;

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5">
      <div>
        <Link href="/manufacturer/catalog/bulk" className="text-xs text-muted-foreground hover:underline">← Bulk Upload</Link>
        <h1 className="mt-1 text-2xl font-semibold">{data.fileName ?? 'Bulk batch'}</h1>
        <p className="text-xs text-muted-foreground">
          {new Date(data.createdAt).toLocaleString()} · {data.totalItems} designs{data.skipAi ? ' · AI skipped (test mode)' : ''}
        </p>
      </div>

      <section className="rounded-xl border bg-card p-5">
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <span>Queued <b>{data.counts.QUEUED}</b></span>
          <span>Processing <b>{data.counts.PROCESSING}</b></span>
          <span className="text-green-700">Done <b>{data.counts.DONE}</b></span>
          <span className={data.counts.FAILED ? 'text-red-600' : ''}>Failed <b>{data.counts.FAILED}</b></span>
        </div>
        <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-[#c9a84c] transition-all" style={{ width: `${pct}%` }} />
        </div>
        {active && (
          <p className="mt-3 text-xs text-muted-foreground">
            Processing in the background — you can close this page, nothing is lost.
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {drafts > 0 && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => act('publish', 'publish', {}, (r) => `Published successfully — ${r.published} design(s) are now Active and live in your catalogue.`)}
              className="rounded-md bg-[#c9a84c] px-3 py-1.5 text-xs font-semibold text-[#17120b] disabled:opacity-60"
            >
              {busy === 'publish' ? 'Publishing…' : `Publish all (${drafts})`}
            </button>
          )}
          {data.counts.FAILED > 0 && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => act('retry-all', 'retry', {}, (r) => `${r.retried} design(s) put back in the queue.`)}
              className="rounded-md border px-3 py-1.5 text-xs font-medium disabled:opacity-60"
            >
              {busy === 'retry-all' ? 'Retrying…' : `Retry all failed (${data.counts.FAILED})`}
            </button>
          )}
          <div className="ml-auto flex gap-1 text-xs">
            {(['ALL', 'FAILED', 'DONE', 'QUEUED'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`rounded-full border px-2.5 py-1 ${filter === f ? 'bg-foreground text-background' : 'text-muted-foreground'}`}
              >
                {f === 'ALL' ? 'All' : f.charAt(0) + f.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </div>
        {notice && (
          <div className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm font-medium text-green-800">
            <span>✓ {notice}</span>
            <Link href="/manufacturer/catalog" className="whitespace-nowrap underline">View catalogue</Link>
          </div>
        )}
        {actionError && <p className="mt-2 text-xs text-red-600">{actionError}</p>}
      </section>

      <section className="overflow-hidden rounded-xl border bg-card">
        <table className="w-full text-left text-xs">
          <thead className="bg-muted/60 text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Row</th>
              <th className="px-3 py-2">Photo</th>
              <th className="px-3 py-2">SKU</th>
              <th className="px-3 py-2">Details</th>
              <th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((i) => (
              <tr key={i.id} className="border-t align-top">
                <td className="px-3 py-2 text-muted-foreground">{i.rowNumber}</td>
                <td className="px-3 py-2">
                  <div className="relative h-12 w-12 overflow-hidden rounded border bg-white">
                    <Image src={i.rawImageUrl} alt={i.sku} fill sizes="48px" className="object-contain" />
                  </div>
                </td>
                <td className="px-3 py-2 font-medium">{i.sku}</td>
                <td className="px-3 py-2 text-muted-foreground">
                  {[i.data.category, i.data.subCategory, i.data.subCategory2].filter(Boolean).join(' › ')}
                  <br />
                  Gross {i.data.grossWeightGrams} gm{i.data.purity ? ` · ${i.data.purity}` : ''} · Karigar {i.data.karigarCode}
                </td>
                <td className="px-3 py-2">
                  <span className={`rounded-full px-2 py-0.5 font-medium ${BADGE[i.status]}`}>{i.status.toLowerCase()}</span>
                  {i.error && <p className="mt-1 text-red-600">{i.error}</p>}
                  {i.productId && i.status === 'DONE' && (
                    <Link href={`/manufacturer/catalog/${i.productId}`} className="mt-1 block underline">
                      {i.designNumber ?? 'Open design'}{i.productStatus === 'DRAFT' ? ' · Draft' : i.productStatus === 'ACTIVE' ? ' · Active' : ''}
                    </Link>
                  )}
                  {i.status === 'FAILED' && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => act(`retry-${i.id}`, 'retry', { itemId: i.id })}
                      className="mt-1 block underline disabled:opacity-60"
                    >
                      {busy === `retry-${i.id}` ? 'Retrying…' : 'Retry'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr><td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">Nothing in this filter.</td></tr>
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}
