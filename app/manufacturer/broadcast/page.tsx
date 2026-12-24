'use client';

import { AlertTriangle, ArrowLeft, Check, Loader2, RefreshCw, Send } from 'lucide-react';
import Image from 'next/image';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { apiPost, useApi } from '@/hooks/use-api';

type Product = { id: string; designNumber: string; category: string | null; imageUrl: string | null };
type Customer = { id: string; name: string; ownerName: string | null; city: string | null; badgeLabel: string | null; phoneHint: string | null; canSend: boolean };
type Options = { configured: boolean; maxImages: number; products: Product[]; audience: Customer[]; badgeLabels: string[] };
type Counts = { PENDING: number; SENDING: number; SENT: number; FAILED: number };
type BroadcastRow = { id: string; message: string; designNumbers: string[]; imageUrls: string[]; audienceLabel: string | null; createdAt: string; counts: Counts };
type Recipient = { id: string; storeName: string; status: keyof Counts; error: string | null; attempts: number; sentAt: string | null };
type BroadcastDetail = BroadcastRow & { recipients: Recipient[] };

const fmt = (v: string) => new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const inFlight = (c: Counts) => c.PENDING + c.SENDING > 0;

const STATUS_STYLE: Record<keyof Counts, string> = {
  PENDING: 'bg-muted text-muted-foreground',
  SENDING: 'bg-amber-100 text-amber-800',
  SENT: 'bg-emerald-100 text-emerald-800',
  FAILED: 'bg-red-100 text-red-700',
};

export default function BroadcastPage() {
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const { data: options, error, loading } = useApi<Options>(
    `/api/manufacturer/broadcasts/options${query ? `?search=${encodeURIComponent(query)}` : ''}`,
    '/manufacturer/login',
  );
  const history = useApi<BroadcastRow[]>('/api/manufacturer/broadcasts', '/manufacturer/login');

  const [picked, setPicked] = useState<Product[]>([]);
  const [storeIds, setStoreIds] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState('');
  const [step, setStep] = useState<'compose' | 'preview'>('compose');
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const max = options?.maxImages ?? 5;
  const audience = useMemo(() => options?.audience ?? [], [options]);
  const chosen = useMemo(() => audience.filter((a) => storeIds.has(a.id)), [audience, storeIds]);
  const sendable = chosen.filter((a) => a.canSend);

  function togglePhoto(p: Product) {
    setPicked((cur) => (cur.some((x) => x.id === p.id) ? cur.filter((x) => x.id !== p.id) : cur.length < max ? [...cur, p] : cur));
  }
  function toggleStore(id: string) {
    setStoreIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleGroup(label: string) {
    const members = audience.filter((a) => a.badgeLabel === label && a.canSend);
    const allIn = members.every((m) => storeIds.has(m.id));
    setStoreIds((cur) => {
      const next = new Set(cur);
      members.forEach((m) => (allIn ? next.delete(m.id) : next.add(m.id)));
      return next;
    });
  }

  function toPreview() {
    if (picked.length === 0) return setFormError('Select 1 to 5 photos.');
    if (sendable.length === 0) return setFormError('Select at least one customer with a valid mobile number.');
    if (!message.trim()) return setFormError('Write a short collection message.');
    setFormError(null);
    setStep('preview');
  }

  async function confirmAndSend() {
    setSending(true);
    setFormError(null);
    try {
      const groups = [...new Set(sendable.map((c) => c.badgeLabel))];
      const audienceLabel = groups.length === 1 && groups[0] ? groups[0] : `${sendable.length} customers`;
      const res = (await apiPost('/api/manufacturer/broadcasts', {
        message: message.trim(),
        productIds: picked.map((p) => p.id),
        storeIds: sendable.map((c) => c.id),
        audienceLabel,
        confirmed: true,
      })) as { id: string };
      setPicked([]);
      setStoreIds(new Set());
      setMessage('');
      setStep('compose');
      setOpenId(res.id);
      history.reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Could not send.');
    } finally {
      setSending(false);
    }
  }

  if (loading && !options) return <div className="flex justify-center p-16"><Loader2 className="h-5 w-5 animate-spin" /></div>;
  if (error || !options) return <p className="p-6 text-sm text-red-600">{error ?? 'Failed to load'}</p>;

  return (
    <div className="mx-auto max-w-5xl space-y-8 p-4 sm:p-6">
      <div>
        <h1 className="text-xl font-semibold">New stock broadcast</h1>
        <p className="text-sm text-muted-foreground">Share new designs with your customers on WhatsApp. Nothing is sent until you confirm the preview.</p>
      </div>

      {!options.configured && (
        <div className="flex gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> WhatsApp is not configured on the server, so sending is disabled.
        </div>
      )}

      {step === 'compose' ? (
        <div className="space-y-6">
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">1. Photos <span className="font-normal text-muted-foreground">({picked.length}/{max} selected)</span></h2>
              <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(search.trim()); }}>
                <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search design no." className="h-8 w-44" />
                <Button type="submit" size="sm" variant="outline">Search</Button>
              </form>
            </div>
            {options.products.length === 0 ? (
              <p className="text-sm text-muted-foreground">No active designs with photos found.</p>
            ) : (
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-6">
                {options.products.map((p) => {
                  const idx = picked.findIndex((x) => x.id === p.id);
                  const on = idx >= 0;
                  return (
                    <button key={p.id} type="button" onClick={() => togglePhoto(p)} disabled={!on && picked.length >= max}
                      className={`relative aspect-square overflow-hidden rounded-lg border bg-white text-left transition ${on ? 'ring-2 ring-[#c9a84c]' : 'hover:border-[#c9a84c]/60'} disabled:opacity-40`}>
                      {p.imageUrl && <Image src={p.imageUrl} alt={p.designNumber} fill sizes="160px" className="object-contain" />}
                      <span className="absolute inset-x-0 bottom-0 bg-black/55 px-1.5 py-0.5 text-[11px] text-white">{p.designNumber}</span>
                      {on && <span className="absolute right-1 top-1 grid h-5 w-5 place-items-center rounded-full bg-[#c9a84c] text-[11px] font-semibold text-white">{idx + 1}</span>}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold">2. Customers <span className="font-normal text-muted-foreground">({sendable.length} selected)</span></h2>
            {options.badgeLabels.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {options.badgeLabels.map((label) => {
                  const members = audience.filter((a) => a.badgeLabel === label && a.canSend);
                  const all = members.length > 0 && members.every((m) => storeIds.has(m.id));
                  return (
                    <button key={label} type="button" onClick={() => toggleGroup(label)}
                      className={`rounded-full border px-3 py-1 text-xs ${all ? 'border-[#c9a84c] bg-[#c9a84c]/15 font-medium' : 'hover:border-[#c9a84c]/60'}`}>
                      {all && <Check className="mr-1 inline h-3 w-3" />}{label} · {members.length}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="max-h-72 divide-y overflow-y-auto rounded-lg border">
              {audience.map((a) => (
                <label key={a.id} className={`flex items-center gap-3 px-3 py-2 text-sm ${a.canSend ? 'cursor-pointer hover:bg-muted/40' : 'opacity-50'}`}>
                  <input type="checkbox" checked={storeIds.has(a.id)} disabled={!a.canSend} onChange={() => toggleStore(a.id)} />
                  <span className="min-w-0 flex-1 truncate">{a.name}{a.city ? <span className="text-muted-foreground"> · {a.city}</span> : null}</span>
                  {a.badgeLabel && <span className="rounded bg-muted px-1.5 py-0.5 text-[11px]">{a.badgeLabel}</span>}
                  <span className="text-xs text-muted-foreground">{a.canSend ? a.phoneHint : 'No valid number'}</span>
                </label>
              ))}
              {audience.length === 0 && <p className="p-3 text-sm text-muted-foreground">No approved customers yet.</p>}
            </div>
          </section>

          <section className="space-y-2">
            <h2 className="text-sm font-semibold">3. Message</h2>
            <textarea value={message} onChange={(e) => setMessage(e.target.value)} maxLength={300} rows={3}
              placeholder="e.g. Our new Antique Bangles collection has just arrived. Do take a look!"
              className="w-full rounded-lg border bg-background p-3 text-sm" />
            <p className="text-right text-xs text-muted-foreground">{message.length}/300</p>
          </section>

          {formError && <p className="text-sm text-red-600">{formError}</p>}
          <Button onClick={toPreview} disabled={!options.configured} className="gap-2"><Send className="h-4 w-4" /> Preview</Button>
        </div>
      ) : (
        <div className="space-y-5">
          <button type="button" onClick={() => setStep('compose')} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-4 w-4" /> Back to edit
          </button>
          <div className="grid gap-6 md:grid-cols-[320px_1fr]">
            <div className="rounded-2xl bg-[#e7ddd0] p-3">
              <div className="space-y-2 rounded-xl bg-white p-2 shadow">
                <div className={picked.length === 1 ? '' : 'flex gap-2 overflow-x-auto'}>
                  {picked.map((p) => (
                    <div key={p.id} className={`relative aspect-square overflow-hidden rounded-lg bg-white ${picked.length === 1 ? 'w-full' : 'w-40 shrink-0 border'}`}>
                      {p.imageUrl && <Image src={p.imageUrl} alt={p.designNumber} fill sizes="320px" className="object-contain" />}
                      {picked.length > 1 && <span className="absolute inset-x-0 bottom-0 bg-black/55 px-1.5 py-0.5 text-[11px] text-white">{p.designNumber}</span>}
                    </div>
                  ))}
                </div>
                <p className="whitespace-pre-wrap px-1 text-sm">Hello <b>[customer name]</b>, {message.trim()}</p>
                <p className="px-1 text-right text-[10px] text-muted-foreground">Jewel Factory</p>
              </div>
            </div>
            <div className="space-y-3 text-sm">
              <p><b>{picked.length}</b> photo{picked.length > 1 ? 's' : ''}: {picked.map((p) => p.designNumber).join(', ')}</p>
              <p>Will be sent to <b>{sendable.length}</b> customer{sendable.length > 1 ? 's' : ''}:</p>
              <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-muted-foreground">
                {sendable.map((c) => <li key={c.id}>{c.name}</li>)}
              </ul>
              {formError && <p className="text-red-600">{formError}</p>}
              <Button onClick={confirmAndSend} disabled={sending} className="gap-2">
                {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Confirm &amp; send
              </Button>
            </div>
          </div>
        </div>
      )}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold">Sent broadcasts</h2>
        {(history.data ?? []).length === 0 && <p className="text-sm text-muted-foreground">No broadcasts yet.</p>}
        {(history.data ?? []).map((b) => (
          <BroadcastCard key={b.id} row={b} open={openId === b.id} onToggle={() => setOpenId(openId === b.id ? null : b.id)} onChanged={history.reload} />
        ))}
      </section>
    </div>
  );
}

function BroadcastCard({ row, open, onToggle, onChanged }: { row: BroadcastRow; open: boolean; onToggle: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<BroadcastDetail | null>(null);
  const [retrying, setRetrying] = useState(false);
  const live = inFlight(row.counts);

  const loadDetail = useCallback(async () => {
    const res = await fetch(`/api/manufacturer/broadcasts/${row.id}`, { cache: 'no-store', credentials: 'same-origin' });
    const json = (await res.json().catch(() => null)) as { data?: BroadcastDetail } | null;
    if (json?.data) setDetail(json.data);
  }, [row.id]);

  // Poll while anything is still sending so Sent/Failed appears without a refresh.
  useEffect(() => {
    if (!open && !live) return;
    if (open) void loadDetail();
    if (!live) return;
    const t = setInterval(() => { onChanged(); if (open) void loadDetail(); }, 4000);
    return () => clearInterval(t);
  }, [open, live, loadDetail, onChanged]);

  async function retry(recipientId?: string) {
    setRetrying(true);
    try {
      await apiPost(`/api/manufacturer/broadcasts/${row.id}/retry`, recipientId ? { recipientId } : {});
      onChanged();
      setTimeout(() => void loadDetail(), 800);
    } finally {
      setRetrying(false);
    }
  }

  const c = row.counts;
  return (
    <div className="rounded-lg border">
      <button type="button" onClick={onToggle} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{row.message}</span>
          <span className="text-xs text-muted-foreground">{fmt(row.createdAt)} · {row.designNumbers.join(', ')} · {row.audienceLabel ?? ''}</span>
        </span>
        <span className="flex gap-1.5 text-xs">
          <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.SENT}`}>{c.SENT} sent</span>
          {c.FAILED > 0 && <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.FAILED}`}>{c.FAILED} failed</span>}
          {live && <span className={`rounded px-2 py-0.5 ${STATUS_STYLE.SENDING}`}>{c.PENDING + c.SENDING} sending…</span>}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t px-4 py-3">
          {c.FAILED > 0 && (
            <Button size="sm" variant="outline" disabled={retrying} onClick={() => retry()} className="gap-2">
              {retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Retry all failed
            </Button>
          )}
          {!detail ? <Loader2 className="h-4 w-4 animate-spin" /> : (
            <ul className="divide-y text-sm">
              {detail.recipients.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate">{r.storeName}</span>
                  <span className={`rounded px-2 py-0.5 text-xs ${STATUS_STYLE[r.status]}`}>{r.status === 'SENT' ? 'Sent' : r.status === 'FAILED' ? 'Failed' : 'Sending…'}</span>
                  {r.status === 'FAILED' && (
                    <>
                      <span className="max-w-[40ch] truncate text-xs text-red-600" title={r.error ?? ''}>{r.error}</span>
                      <button type="button" disabled={retrying} onClick={() => retry(r.id)} className="text-xs underline">Retry</button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
