import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Camera,
  Check,
  ImagePlus,
  Loader2,
  RotateCw,
  ScanLine,
  Settings,
  X,
} from 'lucide-react';
import type {
  Account,
  AppSettings,
  BudgetCycle,
  Transaction,
} from '../db/schema';
import { addTransactions, deleteTransactions } from '../db/repository';
import { roundCurrency } from '../logic/allowance';
import {
  compressReceiptImages,
  getMistralApiKey,
  getMistralModel,
  MAX_RECEIPT_PHOTOS,
  MISTRAL_MODEL_PRESETS,
  runReceiptScanQueue,
  setMistralApiKey,
  setMistralModel,
  validateBatchBalances,
  type CompressedReceiptPhoto,
  type PhotoScanStatus,
  type ScannedEntryDraft,
} from '../logic/receiptScan';

interface ScanReceiptsViewProps {
  cycle: BudgetCycle;
  transactions: Transaction[];
  settings: AppSettings;
  today: string;
  onBack: () => void;
  onOpenConfigs: () => void;
  onSaved: () => void;
  onNotify: (label: string, undo?: () => Promise<void>) => void;
}

export function ScanReceiptsView({
  cycle,
  transactions,
  settings,
  today,
  onBack,
  onOpenConfigs,
  onSaved,
  onNotify,
}: ScanReceiptsViewProps) {
  const [apiKey, setApiKey] = useState(() => getMistralApiKey());
  const [inlineKeyInput, setInlineKeyInput] = useState('');
  const [model, setModel] = useState(() => getMistralModel());

  const [photos, setPhotos] = useState<CompressedReceiptPhoto[]>([]);
  const [photoStatuses, setPhotoStatuses] = useState<
    Record<string, PhotoScanStatus>
  >({});
  const [drafts, setDrafts] = useState<ScannedEntryDraft[]>([]);
  const [compressing, setCompressing] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [scanning, setScanning] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const fileSigByPhotoIdRef = useRef<Map<string, string>>(new Map());

  const handleSaveInlineKey = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = inlineKeyInput.trim();
    if (!cleaned) return;
    setMistralApiKey(cleaned);
    setApiKey(cleaned);
    setInlineKeyInput('');
    onNotify('Mistral API key saved');
  };

  const handleSelectModel = (nextModel: string) => {
    setMistralModel(nextModel);
    setModel(nextModel);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const handleFilesSelected = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const fileList = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (fileList.length === 0) return;

    setNotice(null);
    const remainingSlots = MAX_RECEIPT_PHOTOS - photos.length;
    if (remainingSlots <= 0) {
      setNotice(`Maximum ${MAX_RECEIPT_PHOTOS} photos per scan.`);
      return;
    }

    const existingSigs = new Set(fileSigByPhotoIdRef.current.values());
    const uniqueFiles: File[] = [];
    let skippedDupes = 0;
    for (const file of fileList) {
      const sig = `${file.name}:${file.size}:${file.lastModified}`;
      if (existingSigs.has(sig)) {
        skippedDupes += 1;
        continue;
      }
      existingSigs.add(sig);
      uniqueFiles.push(file);
    }

    if (uniqueFiles.length === 0) {
      setNotice('That photo is already added.');
      return;
    }

    const toProcess = uniqueFiles.slice(0, remainingSlots);
    const notices: string[] = [];
    if (skippedDupes > 0) {
      notices.push(
        `Skipped ${skippedDupes} duplicate ${skippedDupes === 1 ? 'photo' : 'photos'}.`
      );
    }
    if (uniqueFiles.length > remainingSlots) {
      notices.push(
        `Added first ${remainingSlots} photo${remainingSlots === 1 ? '' : 's'} (max ${MAX_RECEIPT_PHOTOS}).`
      );
    }
    if (notices.length > 0) {
      setNotice(notices.join(' '));
    }

    setCompressing({ done: 0, total: toProcess.length });
    try {
      const { photos: compressed, errors } = await compressReceiptImages(
        toProcess,
        (done, total) => {
          if (mountedRef.current) setCompressing({ done, total });
        }
      );
      if (!mountedRef.current) return;
      if (compressed.length > 0) {
        const sigsByName = new Map(
          toProcess.map((f) => [
            f.name || 'receipt.jpg',
            `${f.name}:${f.size}:${f.lastModified}`,
          ])
        );
        for (const p of compressed) {
          const sig = sigsByName.get(p.name);
          if (sig) fileSigByPhotoIdRef.current.set(p.id, sig);
        }
        setPhotos((prev) => [...prev, ...compressed].slice(0, MAX_RECEIPT_PHOTOS));
      }
      if (errors.length > 0) {
        setNotice(errors[0]);
      }
    } finally {
      if (mountedRef.current) setCompressing(null);
    }
  };

  const removePhoto = (photoId: string) => {
    fileSigByPhotoIdRef.current.delete(photoId);
    setPhotos((prev) => prev.filter((p) => p.id !== photoId));
    setPhotoStatuses((prev) => {
      const next = { ...prev };
      delete next[photoId];
      return next;
    });
    setDrafts((prev) => prev.filter((d) => d.sourcePhotoId !== photoId));
  };

  const dismissPhotoStatus = (photoId: string) => {
    setPhotoStatuses((prev) => {
      const next = { ...prev };
      delete next[photoId];
      return next;
    });
  };

  const runScanForPhotos = async (targets: CompressedReceiptPhoto[]) => {
    if (!apiKey || targets.length === 0 || scanning) return;
    setNotice(null);
    setScanning(true);

    const controller = new AbortController();
    abortRef.current = controller;

    // Reset statuses and old drafts only for photos being scanned
    const targetIds = new Set(targets.map((p) => p.id));
    setPhotoStatuses((prev) => {
      const next = { ...prev };
      for (const p of targets) {
        next[p.id] = { state: 'queued' };
      }
      return next;
    });
    setDrafts((prev) => prev.filter((d) => !targetIds.has(d.sourcePhotoId)));

    try {
      await runReceiptScanQueue(targets, {
        apiKey,
        model,
        tags: settings.tags,
        today,
        cycleStartDate: cycle.startDate,
        defaultAccount: settings.defaultAccount ?? 'on_hand',
        signal: controller.signal,
        onItemUpdate: (photoId, status) => {
          if (!mountedRef.current) return;
          setPhotoStatuses((prev) => ({ ...prev, [photoId]: status }));
          if (status.state === 'done' && status.entries.length > 0) {
            setDrafts((prev) => [
              ...prev.filter((d) => d.sourcePhotoId !== photoId),
              ...status.entries,
            ]);
          }
        },
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (mountedRef.current) {
        setScanning(false);
      }
    }
  };

  const handleScanAll = () => {
    const pendingOrFailed = photos.filter((p) => {
      const st = photoStatuses[p.id];
      return !st || st.state === 'error' || st.state === 'queued';
    });
    const targets = pendingOrFailed.length > 0 ? pendingOrFailed : photos;
    void runScanForPhotos(targets);
  };

  const handleRetryPhoto = (photoId: string) => {
    const target = photos.find((p) => p.id === photoId);
    if (!target) return;
    void runScanForPhotos([target]);
  };

  const handleCancelScan = () => {
    abortRef.current?.abort();
  };

  const updateDraft = (
    draftId: string,
    patch: Partial<ScannedEntryDraft>
  ) => {
    setDrafts((prev) =>
      prev.map((d) => (d.id === draftId ? { ...d, ...patch } : d))
    );
  };

  const handleClearAll = () => {
    abortRef.current?.abort();
    fileSigByPhotoIdRef.current.clear();
    setPhotos([]);
    setPhotoStatuses({});
    setDrafts([]);
    setNotice(null);
  };

  const setAllDraftAccounts = (account: Account) => {
    setDrafts((prev) => prev.map((d) => ({ ...d, account })));
  };

  const validation = useMemo(
    () => validateBatchBalances(cycle, transactions, drafts),
    [cycle, transactions, drafts]
  );

  const includedDrafts = useMemo(
    () => drafts.filter((d) => d.included),
    [drafts]
  );

  const includedTotal = useMemo(() => {
    let satang = 0;
    for (const d of includedDrafts) {
      const n = roundCurrency(Number(d.amount));
      if (Number.isFinite(n) && n > 0) satang += Math.round(n * 100);
    }
    return satang / 100;
  }, [includedDrafts]);

  const handleCommit = async () => {
    if (committing || includedDrafts.length === 0 || !validation.ok) return;
    setCommitting(true);
    setNotice(null);
    try {
      const payloads = includedDrafts.map((d) => ({
        type: 'spend' as const,
        amount: roundCurrency(Number(d.amount)),
        account: d.account,
        affectsBudget:
          d.effectiveDate < cycle.startDate ? d.affectsBudget : true,
        tags: d.tags.length > 0 ? d.tags : undefined,
        note: d.note.trim() || undefined,
        effectiveDate: d.effectiveDate,
      }));
      const insertedIds = await addTransactions(cycle, payloads);
      const count = insertedIds.length;
      onNotify(
        `Added ${count} ${count === 1 ? 'entry' : 'entries'}`,
        async () => {
          await deleteTransactions(cycle, insertedIds);
        }
      );
      onSaved();
    } catch (err) {
      setNotice(
        err instanceof Error ? err.message : 'Unable to save scanned entries.'
      );
    } finally {
      if (mountedRef.current) setCommitting(false);
    }
  };

  const completedCount = photos.filter((p) => {
    const st = photoStatuses[p.id]?.state;
    return st === 'done' || st === 'empty' || st === 'error';
  }).length;

  const statusEntries = photos
    .map((photo) => ({ photo, status: photoStatuses[photo.id] }))
    .filter(
      (
        item
      ): item is {
        photo: CompressedReceiptPhoto;
        status: Extract<PhotoScanStatus, { state: 'error' | 'empty' }>;
      } => item.status?.state === 'error' || item.status?.state === 'empty'
    );

  const photoMap = useMemo(
    () => new Map(photos.map((p) => [p.id, p])),
    [photos]
  );

  return (
    <div className="space-y-4 max-w-2xl mx-auto">
      {/* Compact Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="h-9 w-9 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-center text-slate-300 hover:border-slate-700 transition shrink-0"
            aria-label="Back"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="min-w-0">
            <h1 className="text-base font-bold leading-tight truncate">
              Scan Receipts
            </h1>
            <p className="text-[11px] text-slate-400 truncate">{model}</p>
          </div>
        </div>
        {(photos.length > 0 || drafts.length > 0) && (
          <button
            type="button"
            onClick={handleClearAll}
            disabled={committing}
            className="text-xs font-semibold text-slate-400 hover:text-slate-200 px-2.5 py-1.5 rounded-lg"
          >
            Clear
          </button>
        )}
      </div>

      {/* Inline Model Switcher Pills */}
      {apiKey && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {MISTRAL_MODEL_PRESETS.map((preset) => (
            <button
              type="button"
              key={preset.id}
              disabled={scanning}
              onClick={() => handleSelectModel(preset.id)}
              className={`btn-press px-2.5 py-1.5 rounded-full text-[11px] font-semibold border shrink-0 disabled:opacity-50 ${
                model === preset.id
                  ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {preset.label}
            </button>
          ))}
          {!MISTRAL_MODEL_PRESETS.some((p) => p.id === model) && (
            <span className="px-2.5 py-1.5 rounded-full text-[11px] font-mono font-semibold border bg-emerald-500/20 border-emerald-500/60 text-emerald-300 shrink-0">
              {model}
            </span>
          )}
        </div>
      )}

      {/* Missing API Key State (with inline quick-save) */}
      {!apiKey && (
        <form
          onSubmit={handleSaveInlineKey}
          className="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <p className="text-sm font-semibold text-slate-100">
                Mistral API key needed
              </p>
              <p className="text-xs text-slate-400">
                Stored on this device only. Excluded from backups.
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenConfigs}
              className="btn-press h-8 px-3 rounded-xl bg-slate-800 text-slate-200 text-xs font-semibold flex items-center gap-1.5 shrink-0"
            >
              <Settings className="w-3.5 h-3.5" /> Configs
            </button>
          </div>
          <div className="flex gap-2">
            <input
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste Mistral API key"
              value={inlineKeyInput}
              onChange={(e) => setInlineKeyInput(e.target.value)}
              className="flex-1 min-w-0 rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs font-mono focus:outline-none focus:border-emerald-500"
            />
            <button
              type="submit"
              disabled={!inlineKeyInput.trim()}
              className="btn-press h-9 px-3.5 rounded-xl bg-emerald-500 text-slate-950 text-xs font-bold shrink-0 disabled:opacity-40"
            >
              Save Key
            </button>
          </div>
        </form>
      )}

      {/* Capture Card */}
      {apiKey && (
        <section className="rounded-2xl bg-slate-900 border border-slate-800 p-4 space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={
                Boolean(compressing) ||
                scanning ||
                photos.length >= MAX_RECEIPT_PHOTOS
              }
              onClick={() => cameraInputRef.current?.click()}
              className="h-11 rounded-xl bg-emerald-500 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 disabled:opacity-40 transition"
            >
              <Camera className="w-4 h-4" /> Take Photo
            </button>
            <button
              type="button"
              disabled={
                Boolean(compressing) ||
                scanning ||
                photos.length >= MAX_RECEIPT_PHOTOS
              }
              onClick={() => galleryInputRef.current?.click()}
              className="h-11 rounded-xl bg-slate-950 border border-slate-800 text-slate-200 font-semibold text-xs flex items-center justify-center gap-1.5 hover:border-slate-700 disabled:opacity-40 transition"
            >
              <ImagePlus className="w-4 h-4" /> Choose Photos
            </button>
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={handleFilesSelected}
              className="hidden"
            />
            <input
              ref={galleryInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/*"
              multiple
              onChange={handleFilesSelected}
              className="hidden"
            />
          </div>

          {compressing && (
            <div className="flex items-center gap-2 text-xs text-slate-300">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
              <span>
                Optimizing photo {compressing.done}/{compressing.total}...
              </span>
            </div>
          )}

          {notice && (
            <div
              role="alert"
              className="rounded-xl bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-xs text-amber-200 flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <span className="min-w-0 break-words leading-relaxed select-text">
                {notice}
              </span>
            </div>
          )}

          {photos.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 overflow-x-auto pb-1">
                {photos.map((photo) => {
                  const st = photoStatuses[photo.id]?.state;
                  return (
                    <div
                      key={photo.id}
                      className="relative w-16 h-16 rounded-xl overflow-hidden border border-slate-700 bg-slate-950 shrink-0"
                    >
                      <img
                        src={photo.dataUrl}
                        alt={photo.name}
                        className="w-full h-full object-cover"
                      />
                      {st === 'scanning' && (
                        <div className="absolute inset-0 bg-slate-950/65 flex items-center justify-center">
                          <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
                        </div>
                      )}
                      {st === 'done' && (
                        <div className="absolute bottom-1 left-1 w-4 h-4 rounded-full bg-emerald-500 text-slate-950 flex items-center justify-center">
                          <Check className="w-2.5 h-2.5 stroke-[3]" />
                        </div>
                      )}
                      {st === 'error' && (
                        <div className="absolute bottom-1 left-1 w-4 h-4 rounded-full bg-rose-500 text-white flex items-center justify-center">
                          <AlertCircle className="w-2.5 h-2.5" />
                        </div>
                      )}
                      {!scanning && (
                        <button
                          type="button"
                          onClick={() => removePhoto(photo.id)}
                          aria-label={`Remove ${photo.name}`}
                          className="absolute top-1 right-1 w-5 h-5 rounded-full bg-slate-950/80 text-slate-200 flex items-center justify-center hover:bg-rose-500"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
                <span className="text-[11px] text-slate-500 pl-1 shrink-0 tabular-nums">
                  {photos.length}/{MAX_RECEIPT_PHOTOS}
                </span>
              </div>

              <div className="flex gap-2">
                {scanning ? (
                  <>
                    <div className="flex-1 h-10 rounded-xl bg-slate-950 border border-slate-800 px-3 flex items-center gap-2 text-xs text-slate-200">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400 shrink-0" />
                      <span className="tabular-nums">
                        Scanning {completedCount}/{photos.length}...
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleCancelScan}
                      className="h-10 px-4 rounded-xl bg-slate-800 text-xs font-semibold text-slate-200"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(compressing)}
                    onClick={handleScanAll}
                    className="w-full h-10 rounded-xl bg-emerald-500/20 border border-emerald-500/50 text-emerald-300 font-bold text-xs flex items-center justify-center gap-1.5 hover:bg-emerald-500/30 disabled:opacity-40 transition"
                  >
                    <ScanLine className="w-4 h-4" />
                    Scan {photos.length}{' '}
                    {photos.length === 1 ? 'Photo' : 'Photos'}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Per-photo Error / Empty Inline Cards */}
      {statusEntries.length > 0 && (
        <div className="space-y-2">
          {statusEntries.map(({ photo, status }) => (
            <div
              key={photo.id}
              className={`rounded-xl border p-2.5 flex items-start gap-2.5 text-xs ${
                status.state === 'error'
                  ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                  : 'bg-slate-900 border-slate-800 text-slate-300'
              }`}
            >
              <img
                src={photo.dataUrl}
                alt={photo.name}
                className="w-9 h-9 rounded-lg object-cover shrink-0 border border-slate-800"
              />
              <p className="flex-1 min-w-0 whitespace-pre-wrap break-words leading-relaxed select-text">
                {status.state === 'error'
                  ? status.message
                  : 'No receipt found in photo.'}
              </p>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => handleRetryPhoto(photo.id)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 text-slate-100 font-semibold flex items-center gap-1 shrink-0 disabled:opacity-40"
                >
                  <RotateCw className="w-3 h-3" /> Retry
                </button>
                <button
                  type="button"
                  onClick={() => dismissPhotoStatus(photo.id)}
                  aria-label="Dismiss"
                  className="p-1 text-slate-400 hover:text-slate-200 shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Review Entry Cards */}
      {drafts.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <h2 className="text-xs uppercase tracking-wider text-slate-400 font-semibold">
              Review ({includedDrafts.length}/{drafts.length})
            </h2>
            <div className="flex items-center gap-2">
              {drafts.length > 1 && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setAllDraftAccounts('on_hand')}
                    className="btn-press px-2 py-0.5 rounded-lg bg-slate-800 text-[10px] font-semibold text-slate-300 hover:text-white"
                  >
                    All Cash
                  </button>
                  <button
                    type="button"
                    onClick={() => setAllDraftAccounts('bank')}
                    className="btn-press px-2 py-0.5 rounded-lg bg-slate-800 text-[10px] font-semibold text-slate-300 hover:text-white"
                  >
                    All Bank
                  </button>
                </div>
              )}
              <span className="text-xs text-slate-400 tabular-nums">
                Cash ฿{validation.onHandAvailable.toLocaleString()} · Bank ฿
                {validation.bankAvailable.toLocaleString()}
              </span>
            </div>
          </div>

          {drafts.map((draft) => {
            const isOverdrawn =
              draft.included && validation.overdraftAccounts.has(draft.account);
            const entryError = draft.included
              ? validation.entryErrors[draft.id]
              : undefined;
            const isPreCycle = draft.effectiveDate < cycle.startDate;
            const sourcePhoto = photoMap.get(draft.sourcePhotoId);

            return (
              <div
                key={draft.id}
                className={`rounded-2xl border p-3.5 space-y-2.5 transition ${
                  !draft.included
                    ? 'bg-slate-900/40 border-slate-800/70 opacity-55'
                    : isOverdrawn || entryError
                      ? 'bg-slate-900 border-rose-500/60'
                      : 'bg-slate-900 border-slate-800'
                }`}
              >
                {/* Row 1: Include toggle, amount, currency badge, source thumb */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      updateDraft(draft.id, { included: !draft.included })
                    }
                    aria-label={
                      draft.included ? 'Reject entry' : 'Accept entry'
                    }
                    className={`h-7 w-7 rounded-lg flex items-center justify-center shrink-0 transition ${
                      draft.included
                        ? 'bg-emerald-500 text-slate-950'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {draft.included ? (
                      <Check className="w-4 h-4 stroke-[2.5]" />
                    ) : (
                      <X className="w-4 h-4" />
                    )}
                  </button>

                  <div className="flex items-center gap-1 flex-1 min-w-0">
                    <span className="text-slate-400 font-semibold text-sm">
                      ฿
                    </span>
                    <input
                      type="number"
                      inputMode="decimal"
                      min={0}
                      step="any"
                      aria-label="Entry amount"
                      value={draft.amount}
                      onChange={(e) =>
                        updateDraft(draft.id, { amount: e.target.value })
                      }
                      className={`w-full bg-transparent text-xl font-bold tabular-nums focus:outline-none ${
                        !draft.included ? 'line-through' : ''
                      }`}
                    />
                  </div>

                  {draft.currency !== 'THB' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/35 text-[10px] font-semibold text-amber-200 shrink-0">
                      <AlertTriangle className="w-3 h-3" />
                      {draft.currency}
                    </span>
                  )}

                  {sourcePhoto && (
                    <img
                      src={sourcePhoto.dataUrl}
                      alt=""
                      className="w-7 h-7 rounded-md object-cover border border-slate-700 shrink-0"
                    />
                  )}
                </div>

                {/* Row 2: Note */}
                <input
                  type="text"
                  aria-label="Entry note"
                  placeholder="Merchant or note"
                  maxLength={80}
                  value={draft.note}
                  onChange={(e) =>
                    updateDraft(draft.id, { note: e.target.value })
                  }
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
                />

                {/* Row 3: Account + Date */}
                <div className="flex items-center gap-2">
                  <div className="grid grid-cols-2 gap-1 bg-slate-950 border border-slate-800 p-0.5 rounded-xl shrink-0">
                    {(['on_hand', 'bank'] as Account[]).map((acc) => (
                      <button
                        type="button"
                        key={acc}
                        onClick={() => updateDraft(draft.id, { account: acc })}
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition ${
                          draft.account === acc
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'text-slate-400'
                        }`}
                      >
                        {acc === 'on_hand' ? 'Cash' : 'Bank'}
                      </button>
                    ))}
                  </div>
                  <input
                    type="date"
                    aria-label="Entry date"
                    max={today}
                    value={draft.effectiveDate}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      if (!nextDate) return;
                      const wasPreCycle = draft.effectiveDate < cycle.startDate;
                      const nextIsPreCycle = nextDate < cycle.startDate;
                      updateDraft(draft.id, {
                        effectiveDate: nextDate,
                        affectsBudget: nextIsPreCycle
                          ? wasPreCycle
                            ? draft.affectsBudget
                            : false
                          : true,
                      });
                    }}
                    className="flex-1 min-w-0 rounded-xl bg-slate-950 border border-slate-800 px-2.5 py-1.5 text-xs"
                  />
                </div>

                {/* Row 4: Tags */}
                <div className="flex flex-wrap gap-1.5">
                  {settings.tags.map((t) => {
                    const isSelected = draft.tags.some(
                      (s) => s.toLowerCase() === t.toLowerCase()
                    );
                    return (
                      <button
                        type="button"
                        key={t}
                        aria-pressed={isSelected}
                        onClick={() =>
                          updateDraft(draft.id, {
                            tags: isSelected
                              ? draft.tags.filter(
                                  (s) => s.toLowerCase() !== t.toLowerCase()
                                )
                              : [...draft.tags, t],
                          })
                        }
                        className={`btn-press px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                          isSelected
                            ? 'bg-emerald-500 border-emerald-500 text-slate-950 font-semibold'
                            : 'bg-slate-800 border-slate-700/80 text-slate-300'
                        }`}
                      >
                        {t}
                      </button>
                    );
                  })}
                </div>

                {isPreCycle && draft.included && (
                  <label className="flex items-start gap-2 text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-xl px-2.5 py-2">
                    <input
                      type="checkbox"
                      checked={draft.affectsBudget}
                      onChange={(e) =>
                        updateDraft(draft.id, {
                          affectsBudget: e.target.checked,
                        })
                      }
                      className="accent-emerald-500 w-3.5 h-3.5 mt-0.5 shrink-0"
                    />
                    <span>
                      Before cycle start ({cycle.startDate}) — also deduct from
                      this cycle&apos;s budget
                    </span>
                  </label>
                )}

                {entryError && (
                  <p className="text-[11px] text-rose-300 flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    {entryError}
                  </p>
                )}
              </div>
            );
          })}

          {/* Sticky Commit Bar */}
          <div className="sticky bottom-24 md:bottom-4 rounded-2xl bg-slate-900/95 backdrop-blur border border-slate-700 p-3 space-y-2 shadow-xl">
            {validation.overdraftAccounts.size > 0 && (
              <p className="text-[11px] text-rose-300 flex items-center gap-1.5 px-1">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                {validation.overdraftAccounts.has('on_hand') &&
                  `Cash needs ฿${validation.onHandNeeded.toLocaleString()} (฿${validation.onHandAvailable.toLocaleString()} left). `}
                {validation.overdraftAccounts.has('bank') &&
                  `Bank needs ฿${validation.bankNeeded.toLocaleString()} (฿${validation.bankAvailable.toLocaleString()} left).`}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={committing}
                onClick={handleClearAll}
                className="h-11 px-4 rounded-xl bg-slate-800 text-slate-200 font-semibold text-xs disabled:opacity-40"
              >
                Reject All
              </button>
              <button
                type="button"
                disabled={
                  committing ||
                  includedDrafts.length === 0 ||
                  !validation.ok
                }
                onClick={handleCommit}
                className="flex-1 h-11 rounded-xl bg-emerald-500 text-slate-950 font-bold text-sm flex items-center justify-center gap-1.5 disabled:opacity-40 transition"
              >
                {committing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" /> Saving...
                  </>
                ) : (
                  <>
                    Add {includedDrafts.length} (฿
                    {includedTotal.toLocaleString()})
                  </>
                )}
              </button>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
