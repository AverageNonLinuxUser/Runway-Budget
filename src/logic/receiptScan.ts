import type { Account, BudgetCycle, Transaction } from '../db/schema';
import { computeBalances, isValidIsoDate, roundCurrency } from './allowance';

export const MISTRAL_API_KEY_STORAGE = 'runway_mistral_api_key';
export const MISTRAL_MODEL_STORAGE = 'runway_mistral_model';

export const DEFAULT_MISTRAL_MODEL = 'mistral-5-flash';
export const MISTRAL_MODEL_PRESETS = [
  { id: 'mistral-5-flash', label: 'Mistral 5 Flash', note: 'Default · Best value' },
  { id: 'mistral-5-nano', label: 'Mistral 5 Nano', note: 'Fastest · Lowest cost' },
  { id: 'mistral-small-2603', label: 'Small 2603', note: 'GA · Standard' },
  { id: 'mistral-large-4-0', label: 'Large 4.0', note: 'Max accuracy' },
] as const;

const IMAGE_EXT_REGEX = /\.(jpe?g|png|webp|bmp|gif|heic|heif)$/i;
const HEIC_EXT_REGEX = /\.(heic|heif)$/i;
const BE_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

export const MISTRAL_MODEL_REGEX = /^[a-zA-Z0-9._:-]{1,64}$/;
export const MAX_RECEIPT_PHOTOS = 5;
export const MAX_IMAGE_EDGE = 1200;
export const FALLBACK_IMAGE_EDGE = 960;
export const JPEG_QUALITY = 0.75;
export const FALLBACK_JPEG_QUALITY = 0.55;
export const MAX_RECEIPT_AMOUNT = 1_000_000;
export const MAX_SINGLE_REQUEST_BYTES = 2_097_152;
export const MAX_DATA_URL_LENGTH = 1_900_000; // Leave headroom for JSON wrapper & tags
export const SCAN_CONCURRENCY = 2;

export interface CompressedReceiptPhoto {
  id: string;
  name: string;
  dataUrl: string;
  sizeBytes: number;
  width: number;
  height: number;
}

export interface ScannedEntryDraft {
  id: string;
  sourcePhotoId: string;
  included: boolean;
  amount: string;
  note: string;
  effectiveDate: string;
  tags: string[];
  account: Account;
  affectsBudget: boolean;
  currency: string;
}

export type PhotoScanStatus =
  | { state: 'queued' }
  | { state: 'scanning' }
  | { state: 'done'; entries: ScannedEntryDraft[] }
  | { state: 'empty' }
  | { state: 'error'; message: string; code?: string };

export interface BatchBalanceValidation {
  ok: boolean;
  onHandNeeded: number;
  onHandAvailable: number;
  bankNeeded: number;
  bankAvailable: number;
  overdraftAccounts: Set<Account>;
  invalidEntryIds: Set<string>;
  entryErrors: Record<string, string>;
}

function safeStorageGet(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or restricted mode errors
  }
}

function safeStorageRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

export function isValidMistralModel(model: string): boolean {
  return MISTRAL_MODEL_REGEX.test(model.trim());
}

export function getMistralApiKey(): string {
  return safeStorageGet(MISTRAL_API_KEY_STORAGE).trim();
}

export function setMistralApiKey(key: string): void {
  const cleaned = key.trim();
  if (!cleaned) {
    safeStorageRemove(MISTRAL_API_KEY_STORAGE);
    return;
  }
  safeStorageSet(MISTRAL_API_KEY_STORAGE, cleaned);
}

export function clearMistralApiKey(): void {
  safeStorageRemove(MISTRAL_API_KEY_STORAGE);
}

export function getMistralModel(): string {
  const stored = safeStorageGet(MISTRAL_MODEL_STORAGE).trim();
  return isValidMistralModel(stored) ? stored : DEFAULT_MISTRAL_MODEL;
}

export function setMistralModel(model: string): void {
  const cleaned = model.trim();
  if (isValidMistralModel(cleaned)) {
    safeStorageSet(MISTRAL_MODEL_STORAGE, cleaned);
  }
}

function computeScaledDimensions(
  srcWidth: number,
  srcHeight: number,
  maxEdge: number
): { width: number; height: number } {
  const safeW = Math.max(1, srcWidth);
  const safeH = Math.max(1, srcHeight);
  const longest = Math.max(safeW, safeH);
  if (longest <= maxEdge) {
    return { width: safeW, height: safeH };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl.length;
  const base64Len = dataUrl.length - commaIdx - 1;
  return Math.floor((base64Len * 3) / 4);
}

function renderBitmapToJpeg(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  maxEdge: number,
  quality: number
): { dataUrl: string; width: number; height: number; sizeBytes: number } {
  const { width, height } = computeScaledDimensions(srcWidth, srcHeight, maxEdge);
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable.');
    }
    // White backdrop prevents transparent PNG receipts turning black in JPEG
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    return {
      dataUrl,
      width,
      height,
      sizeBytes: estimateBase64Bytes(dataUrl),
    };
  } finally {
    // Release backing store immediately for mobile memory safety
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function loadImageFallback(
  file: File
): Promise<{ image: HTMLImageElement; cleanup: () => void }> {
  const objectUrl = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = 'async';
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(`Unable to decode "${file.name}".`));
      img.src = objectUrl;
    });
    return {
      image: img,
      cleanup: () => {
        img.src = '';
        URL.revokeObjectURL(objectUrl);
      },
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

export async function compressReceiptImage(
  file: File
): Promise<CompressedReceiptPhoto> {
  const isImageMime = file.type.startsWith('image/');
  const isKnownImageExt = file.type === '' && IMAGE_EXT_REGEX.test(file.name);
  if (!isImageMime && !isKnownImageExt) {
    throw new Error(`"${file.name}" is not a supported image.`);
  }

  const isHeic =
    HEIC_EXT_REGEX.test(file.name) ||
    file.type === 'image/heic' ||
    file.type === 'image/heif';

  const loadWithFallback = async (): Promise<{
    source: CanvasImageSource;
    srcWidth: number;
    srcHeight: number;
    cleanup: () => void;
  }> => {
    try {
      const loaded = await loadImageFallback(file);
      return {
        source: loaded.image,
        srcWidth: loaded.image.naturalWidth || loaded.image.width,
        srcHeight: loaded.image.naturalHeight || loaded.image.height,
        cleanup: loaded.cleanup,
      };
    } catch (err) {
      if (isHeic) {
        throw new Error(
          `Unable to decode "${file.name}". Try taking a photo directly or using JPEG/PNG.`,
          { cause: err }
        );
      }
      throw err;
    }
  };

  let decoded: {
    source: CanvasImageSource;
    srcWidth: number;
    srcHeight: number;
    cleanup: () => void;
  };

  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(file);
      decoded = {
        source: bitmap,
        srcWidth: bitmap.width,
        srcHeight: bitmap.height,
        cleanup: () => {
          bitmap?.close();
        },
      };
    } catch {
      decoded = await loadWithFallback();
    }
  } else {
    decoded = await loadWithFallback();
  }

  const { source, srcWidth, srcHeight, cleanup } = decoded;

  try {
    let result = renderBitmapToJpeg(
      source,
      srcWidth,
      srcHeight,
      MAX_IMAGE_EDGE,
      JPEG_QUALITY
    );
    if (result.dataUrl.length > MAX_DATA_URL_LENGTH) {
      result = renderBitmapToJpeg(
        source,
        srcWidth,
        srcHeight,
        FALLBACK_IMAGE_EDGE,
        FALLBACK_JPEG_QUALITY
      );
    }
    if (result.dataUrl.length > MAX_DATA_URL_LENGTH) {
      throw new Error(`"${file.name}" is still too large after compression (max 2 MB).`);
    }

    return {
      id: crypto.randomUUID(),
      name: file.name || 'receipt.jpg',
      dataUrl: result.dataUrl,
      sizeBytes: result.sizeBytes,
      width: result.width,
      height: result.height,
    };
  } finally {
    cleanup();
  }
}

export async function compressReceiptImages(
  files: File[],
  onProgress?: (done: number, total: number) => void
): Promise<{
  photos: CompressedReceiptPhoto[];
  errors: string[];
}> {
  const photos: CompressedReceiptPhoto[] = [];
  const errors: string[] = [];

  for (let i = 0; i < files.length; i++) {
    try {
      const compressed = await compressReceiptImage(files[i]);
      photos.push(compressed);
    } catch (err) {
      errors.push(
        err instanceof Error ? err.message : `Failed to process "${files[i].name}".`
      );
    }
    onProgress?.(i + 1, files.length);
  }

  return { photos, errors };
}

function matchTagsCaseInsensitive(
  rawTags: unknown,
  rawLegacyTag: unknown,
  availableTags: string[]
): string[] {
  const candidates: string[] = [];
  if (Array.isArray(rawTags)) {
    for (const item of rawTags) {
      if (typeof item === 'string') candidates.push(item);
    }
  } else if (typeof rawTags === 'string') {
    candidates.push(...rawTags.split(','));
  }
  if (typeof rawLegacyTag === 'string') {
    candidates.push(rawLegacyTag);
  }

  const lookup = new Map(
    availableTags.map((tag) => [tag.trim().toLowerCase(), tag])
  );
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.trim().toLowerCase();
    if (!key) continue;
    const canonical = lookup.get(key);
    if (!canonical || seen.has(key)) continue;
    seen.add(key);
    matched.push(canonical);
    if (matched.length >= 5) break;
  }
  return matched;
}

function normalizeCurrency(candidate: unknown): string {
  if (typeof candidate !== 'string') return 'THB';
  const cleaned = candidate.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (cleaned.length === 3) return cleaned;
  return 'THB';
}

function normalizeReceiptDate(candidate: unknown): unknown {
  if (typeof candidate !== 'string') return candidate;
  const trimmed = candidate.trim();
  const match = BE_DATE_REGEX.exec(trimmed);
  if (!match) return trimmed;
  const year = Number(match[1]);
  if (year >= 2400 && year <= 2700) {
    return `${year - 543}-${match[2]}-${match[3]}`;
  }
  return trimmed;
}

export function normalizeScannedEntries(
  rawEntries: unknown,
  context: {
    sourcePhotoId: string;
    tags: string[];
    today: string;
    cycleStartDate: string;
    defaultAccount: Account;
  }
): ScannedEntryDraft[] {
  if (!Array.isArray(rawEntries)) return [];

  const drafts: ScannedEntryDraft[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;

    const rawAmount =
      typeof rec.amount === 'number'
        ? rec.amount
        : typeof rec.amount === 'string'
          ? Number(
              rec.amount
                .replace(/^[A-Za-z]{3}\s*/i, '')
                .replace(/[฿$,\s]/g, '')
                .trim()
            )
          : NaN;

    if (
      !Number.isFinite(rawAmount) ||
      rawAmount <= 0 ||
      rawAmount > MAX_RECEIPT_AMOUNT
    ) {
      continue;
    }

    const amount = roundCurrency(rawAmount);
    if (amount <= 0) continue;

    const normalizedDate = normalizeReceiptDate(rec.date);
    const effectiveDate =
      isValidIsoDate(normalizedDate) && normalizedDate <= context.today
        ? normalizedDate
        : context.today;

    const note =
      typeof rec.note === 'string'
        ? rec.note.replace(/\s+/g, ' ').trim().slice(0, 80)
        : '';

    const tags = matchTagsCaseInsensitive(rec.tags, rec.tag, context.tags);
    const currency = normalizeCurrency(rec.currency);

    drafts.push({
      id: crypto.randomUUID(),
      sourcePhotoId: context.sourcePhotoId,
      included: true,
      amount: String(amount),
      note,
      effectiveDate,
      tags,
      account: context.defaultAccount,
      affectsBudget: effectiveDate >= context.cycleStartDate,
      currency,
    });
  }

  return drafts;
}

export function mapScanHttpError(status: number, fallbackMessage?: string): string {
  if (status === 401) return 'Invalid Mistral API key. Check Configs.';
  if (status === 429) return 'Rate limit reached. Wait a moment and retry.';
  if (status === 413) return 'Photo payload exceeds 2 MB limit.';
  if (status === 504) return 'Scan timed out. Retry with a clearer photo.';
  if (status === 400) return fallbackMessage || 'Model or photo was rejected.';
  if (status === 403) return 'Request blocked by origin check.';
  return fallbackMessage || 'Scan failed. Please retry.';
}

export interface ScanQueueOptions {
  apiKey: string;
  model: string;
  tags: string[];
  today: string;
  cycleStartDate: string;
  defaultAccount: Account;
  concurrency?: number;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  onItemUpdate: (photoId: string, status: PhotoScanStatus) => void;
}

export async function runReceiptScanQueue(
  photos: CompressedReceiptPhoto[],
  options: ScanQueueOptions
): Promise<Record<string, PhotoScanStatus>> {
  const fetchFn = options.fetchFn ?? fetch;
  const concurrency = Math.max(
    1,
    Math.min(3, options.concurrency ?? SCAN_CONCURRENCY)
  );
  const results: Record<string, PhotoScanStatus> = {};

  for (const photo of photos) {
    results[photo.id] = { state: 'queued' };
  }

  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      if (options.signal.aborted) return;
      const idx = nextIndex++;
      if (idx >= photos.length) return;

      const photo = photos[idx];
      results[photo.id] = { state: 'scanning' };
      options.onItemUpdate(photo.id, results[photo.id]);

      try {
        const body = JSON.stringify({
          model: options.model,
          image: photo.dataUrl,
          tags: options.tags,
          today: options.today,
        });

        const response = await fetchFn('/api/scan-receipt', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${options.apiKey}`,
          },
          body,
          signal: options.signal,
        });

        let payload: unknown = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }

        if (!response.ok) {
          const rec =
            payload && typeof payload === 'object'
              ? (payload as { error?: unknown; code?: unknown })
              : {};
          const message = mapScanHttpError(
            response.status,
            typeof rec.error === 'string' ? rec.error : undefined
          );
          const code = typeof rec.code === 'string' ? rec.code : undefined;
          results[photo.id] = { state: 'error', message, code };
          options.onItemUpdate(photo.id, results[photo.id]);
          continue;
        }

        const rawEntries =
          payload && typeof payload === 'object'
            ? (payload as { entries?: unknown }).entries
            : null;
        const normalized = normalizeScannedEntries(rawEntries, {
          sourcePhotoId: photo.id,
          tags: options.tags,
          today: options.today,
          cycleStartDate: options.cycleStartDate,
          defaultAccount: options.defaultAccount,
        });

        results[photo.id] =
          normalized.length > 0
            ? { state: 'done', entries: normalized }
            : { state: 'empty' };
        options.onItemUpdate(photo.id, results[photo.id]);
      } catch (err) {
        if (options.signal.aborted) {
          results[photo.id] = {
            state: 'error',
            message: 'Scan canceled.',
            code: 'ABORTED',
          };
          options.onItemUpdate(photo.id, results[photo.id]);
          return;
        }
        const message =
          err instanceof Error && err.message
            ? 'Network error. Check connection and retry.'
            : 'Scan failed. Please retry.';
        results[photo.id] = { state: 'error', message, code: 'NETWORK_ERROR' };
        options.onItemUpdate(photo.id, results[photo.id]);
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(concurrency, photos.length) },
    () => worker()
  );
  await Promise.all(workers);

  return results;
}

export function validateBatchBalances(
  cycle: BudgetCycle,
  existingTxs: Transaction[],
  drafts: ScannedEntryDraft[]
): BatchBalanceValidation {
  const balances = computeBalances(cycle, existingTxs);
  const included = drafts.filter((d) => d.included);

  let onHandSatang = 0;
  let bankSatang = 0;
  const invalidEntryIds = new Set<string>();
  const entryErrors: Record<string, string> = {};

  for (const draft of included) {
    const parsedAmount = roundCurrency(Number(draft.amount));
    if (
      !Number.isFinite(parsedAmount) ||
      parsedAmount <= 0 ||
      parsedAmount > MAX_RECEIPT_AMOUNT
    ) {
      invalidEntryIds.add(draft.id);
      entryErrors[draft.id] = 'Enter an amount between ฿0.01 and ฿1,000,000.';
      continue;
    }
    if (!isValidIsoDate(draft.effectiveDate)) {
      invalidEntryIds.add(draft.id);
      entryErrors[draft.id] = 'Enter a valid date.';
      continue;
    }

    const amtSatang = Math.round(parsedAmount * 100);
    if (draft.account === 'on_hand') onHandSatang += amtSatang;
    else bankSatang += amtSatang;
  }

  const onHandNeeded = onHandSatang / 100;
  const bankNeeded = bankSatang / 100;
  const overdraftAccounts = new Set<Account>();

  if (onHandNeeded > balances.onHand) {
    overdraftAccounts.add('on_hand');
  }
  if (bankNeeded > balances.bank) {
    overdraftAccounts.add('bank');
  }

  return {
    ok: invalidEntryIds.size === 0 && overdraftAccounts.size === 0,
    onHandNeeded,
    onHandAvailable: balances.onHand,
    bankNeeded,
    bankAvailable: balances.bank,
    overdraftAccounts,
    invalidEntryIds,
    entryErrors,
  };
}
