export interface AssetFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  ASSETS: AssetFetcher;
  SCAN_RATE_LIMITER?: RateLimitBinding;
}

export interface WorkerDeps {
  fetchFn?: typeof fetch;
  logFn?: (entry: Record<string, unknown>) => void;
  nowFn?: () => number;
  timeoutMs?: number;
}

export const MAX_BODY_BYTES = 2_097_152; // 2 MB
export const MISTRAL_API_URL = 'https://api.mistral.ai/v1/chat/completions';
export const MISTRAL_TIMEOUT_MS = 45_000;
export const MISTRAL_MAX_TOKENS = 4096;
export const MISTRAL_MODEL_REGEX = /^[a-zA-Z0-9._:-]{1,64}$/;
export const IMAGE_DATA_URL_REGEX =
  /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const BEARER_KEY_REGEX = /^Bearer\s+([A-Za-z0-9._~+/=-]{8,256})$/i;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const CONTENT_LENGTH_REGEX = /^\d+$/;
const COMPAT_RETRY_PATTERN =
  /reasoning_effort|response_format|json_schema|strict|temperature|top_p|extra inputs|unrecognized|unsupported|3051|3054/i;

export function isMistral5Model(model: string): boolean {
  return /^mistral-5(?:-|$)/i.test(model.trim());
}

function stripThinkingBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

function buildMistralRequestBody(
  model: string,
  messages: unknown[],
  compatFallback: boolean
): Record<string, unknown> {
  if (compatFallback) {
    return {
      model,
      max_tokens: MISTRAL_MAX_TOKENS,
      response_format: { type: 'json_object' },
      messages,
    };
  }
  if (isMistral5Model(model)) {
    return {
      model,
      reasoning_effort: 'low',
      max_tokens: MISTRAL_MAX_TOKENS,
      response_format: RECEIPT_RESPONSE_FORMAT,
      messages,
    };
  }
  return {
    model,
    temperature: 0,
    top_p: 1,
    max_tokens: MISTRAL_MAX_TOKENS,
    response_format: RECEIPT_RESPONSE_FORMAT,
    messages,
  };
}

const API_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...API_HEADERS,
      ...extraHeaders,
    },
  });
}

function defaultLog(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}

function isSameOriginRequest(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  const secFetchSite = request.headers.get('sec-fetch-site');

  if (origin !== null && origin !== url.origin) {
    return false;
  }
  if (secFetchSite !== null && secFetchSite !== 'same-origin') {
    return false;
  }
  return origin !== null || secFetchSite !== null;
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value)) {
    return false;
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function stripControlChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      out += ' ';
    } else {
      out += input[i];
    }
  }
  return out;
}

function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = stripControlChars(item).replace(/\s+/g, ' ').trim().slice(0, 32);
    if (cleaned) {
      result.push(cleaned);
      if (result.length >= 30) break;
    }
  }
  return result;
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<{ ok: true; text: string } | { ok: false; status: number; code: string; error: string }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (CONTENT_LENGTH_REGEX.test(trimmed)) {
      const declaredLength = Number(trimmed);
      if (declaredLength > maxBytes) {
        return {
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Image payload exceeds 2 MB limit.',
        };
      }
    }
  }

  if (!request.body) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_BODY',
      error: 'Request body is required.',
    };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          status: 413,
          code: 'PAYLOAD_TOO_LARGE',
          error: 'Image payload exceeds 2 MB limit.',
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'BODY_READ_ERROR',
      error: 'Unable to read request body.',
    };
  }

  if (totalBytes === 0) {
    return {
      ok: false,
      status: 400,
      code: 'EMPTY_BODY',
      error: 'Request body is required.',
    };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(merged) };
}

function buildSystemPrompt(tags: string[], today: string | undefined): string {
  const tagInstruction =
    tags.length > 0
      ? `Choose "tags" as an array of 0 to 3 matching tags strictly from this list when they fit, otherwise []: ${JSON.stringify(tags)}.`
      : 'Set "tags" to [].';
  const dateInstruction = today
    ? `Today is ${today}. If the receipt shows no readable date, omit "date" or set null.`
    : 'If the receipt shows no readable date, omit "date" or set null.';

  return [
    'You extract expense entries from photos of receipts (Thai and/or English).',
    'Return ONLY valid JSON matching: {"entries":[{"amount":number,"note":string,"date":"YYYY-MM-DD"|null,"tags":string[],"currency":string}]}.',
    'Rules:',
    '- Return one entry per distinct receipt in the photo using the final amount paid (Net Total / ยอดสุทธิ / จำนวนเงิน) AFTER all discounts.',
    '- Account for all discounts (discount / ส่วนลด / คูปอง / coupon / โปรโมชั่น / member discount / points redeemed / แลกคะแนน): use the discounted net total actually paid, not the pre-discount subtotal.',
    '- Ignore cash tendered (รับเงิน), change (เงินทอน), pre-discount subtotal, VAT breakdown, and reference numbers.',
    '- Do NOT split line items of the same receipt into separate entries.',
    '- If multiple separate receipts appear in the photo, return one entry for each receipt.',
    '- If no receipt is visible or no total can be read, return {"entries":[]}.',
    '- "amount" must be a positive number (no currency symbols or commas).',
    '- "note" should be a short merchant or expense summary (max 80 characters).',
    '- "currency" should be an ISO 4217 code (default "THB" for Thai Baht / ฿).',
    '- Convert Thai Buddhist Era years (BE, e.g. 2569) to Gregorian years (subtract 543, e.g. 2026).',
    `- ${tagInstruction}`,
    `- ${dateInstruction}`,
  ].join('\n');
}

const RECEIPT_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'receipt_entries',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              amount: { type: 'number' },
              note: { type: 'string' },
              date: { anyOf: [{ type: 'string' }, { type: 'null' }] },
              tags: { type: 'array', items: { type: 'string' } },
              currency: { type: 'string' },
            },
            required: ['amount', 'note', 'date', 'tags', 'currency'],
            additionalProperties: false,
          },
        },
      },
      required: ['entries'],
      additionalProperties: false,
    },
  },
} as const;

function extractAssistantResult(payload: unknown): {
  text: string | null;
  finishReason?: string;
} {
  if (!payload || typeof payload !== 'object') return { text: null };
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return { text: null };
  const first = choices[0] as { message?: unknown; finish_reason?: unknown };
  const finishReason =
    typeof first?.finish_reason === 'string' ? first.finish_reason : undefined;
  const message = first?.message;
  if (!message || typeof message !== 'object') return { text: null, finishReason };
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') {
    const cleaned = stripThinkingBlocks(content);
    return { text: cleaned || null, finishReason };
  }
  if (Array.isArray(content)) {
    const joined = stripThinkingBlocks(
      content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object') {
            const rec = part as { type?: unknown; text?: unknown };
            if (rec.type === 'thinking') return '';
            if (typeof rec.text === 'string') return rec.text;
          }
          return '';
        })
        .join('')
    );
    return { text: joined || null, finishReason };
  }
  return { text: null, finishReason };
}

function tryParseJsonLoose(rawText: string): unknown | undefined {
  let cleaned = rawText.trim();
  const fencedMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fencedMatch) {
    cleaned = fencedMatch[1].trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    // Fall back to first JSON object or array slice when model adds prose
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } catch {
        // continue
      }
    }
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      try {
        return JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
      } catch {
        // continue
      }
    }
    return undefined;
  }
}

function sanitizeParsedEntries(items: unknown[]): unknown[] {
  return items.slice(0, 20).map((item) => {
    if (!item || typeof item !== 'object') return item;
    const rec = item as Record<string, unknown>;
    return {
      amount: rec.amount,
      note: rec.note,
      date: rec.date,
      tags: rec.tags,
      ...(rec.tag !== undefined ? { tag: rec.tag } : {}),
      currency: rec.currency,
    };
  });
}

function parseEntriesFromAssistantText(rawText: string):
  | { ok: true; entries: unknown[] }
  | { ok: false; shape: 'invalid_json' | 'missing_entries' | 'primitive' } {
  const parsed = tryParseJsonLoose(rawText);
  if (parsed === undefined) {
    return { ok: false, shape: 'invalid_json' };
  }
  if (Array.isArray(parsed)) {
    return { ok: true, entries: sanitizeParsedEntries(parsed) };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, shape: 'primitive' };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of ['entries', 'receipts', 'items', 'expenses', 'transactions']) {
    if (Array.isArray(obj[key])) {
      return { ok: true, entries: sanitizeParsedEntries(obj[key] as unknown[]) };
    }
  }
  if ('amount' in obj) {
    return { ok: true, entries: sanitizeParsedEntries([obj]) };
  }
  return { ok: false, shape: 'missing_entries' };
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

async function inspectUpstreamError(
  response: Response,
  apiKey: string
): Promise<{ safeReason: string | null; shouldRetryCompat: boolean }> {
  let raw: string;
  try {
    raw = (await response.text()).slice(0, 4096);
  } catch {
    return { safeReason: null, shouldRetryCompat: false };
  }
  if (!raw.trim()) {
    return { safeReason: null, shouldRetryCompat: false };
  }

  const shouldRetryCompat =
    (response.status === 400 || response.status === 422) &&
    COMPAT_RETRY_PATTERN.test(raw);

  const formatCodePrefix = (code: unknown): string => {
    if (typeof code === 'string' && code.trim()) return `[code ${code.trim()}] `;
    if (typeof code === 'number' && Number.isFinite(code)) return `[code ${code}] `;
    return '';
  };

  let message: string | null = null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.message === 'string') {
      message = `${formatCodePrefix(parsed.code)}${parsed.message}`;
    } else if (typeof parsed.detail === 'string') {
      message = `${formatCodePrefix(parsed.code)}${parsed.detail}`;
    } else if (
      parsed.error &&
      typeof parsed.error === 'object' &&
      typeof (parsed.error as { message?: unknown }).message === 'string'
    ) {
      const errObj = parsed.error as { message: string; code?: unknown };
      message = `${formatCodePrefix(errObj.code ?? parsed.code)}${errObj.message}`;
    } else if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
      const parts = parsed.detail
        .slice(0, 5)
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const rec = item as { loc?: unknown; msg?: unknown };
          if (typeof rec.msg !== 'string' || !rec.msg.trim()) return null;
          const loc = Array.isArray(rec.loc)
            ? `${rec.loc.map(String).join('.')}: `
            : '';
          return `${loc}${rec.msg}`;
        })
        .filter((part): part is string => Boolean(part));
      if (parts.length > 0) {
        message = parts.join('; ');
      }
    }
  } catch {
    message = raw;
  }

  if (!message) {
    return { safeReason: null, shouldRetryCompat };
  }
  const scrubbed = stripControlChars(message)
    .replaceAll(apiKey, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000);
  return { safeReason: scrubbed || null, shouldRetryCompat };
}

export function createWorkerHandler(deps: WorkerDeps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const logFn = deps.logFn ?? defaultLog;
  const nowFn = deps.nowFn ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? MISTRAL_TIMEOUT_MS;

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);

      if (!url.pathname.startsWith('/api/')) {
        return env.ASSETS.fetch(request);
      }

      if (url.pathname !== '/api/scan-receipt') {
        return jsonResponse(404, {
          error: 'API route not found.',
          code: 'NOT_FOUND',
        });
      }

      const startMs = nowFn();
      let loggedModel = '';

      const emitLog = (
        event: string,
        status: number,
        errorCode?: string,
        meta?: Record<string, unknown>
      ) => {
        logFn({
          event,
          status,
          model: loggedModel || undefined,
          durationMs: Math.max(0, nowFn() - startMs),
          ...(errorCode ? { errorCode } : {}),
          ...(meta ?? {}),
        });
      };

      if (request.method !== 'POST') {
        emitLog('scan_rejected', 405, 'METHOD_NOT_ALLOWED');
        return jsonResponse(
          405,
          { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' },
          { Allow: 'POST' }
        );
      }

      if (!isSameOriginRequest(request, url)) {
        emitLog('scan_rejected', 403, 'CROSS_ORIGIN_REJECTED');
        return jsonResponse(403, {
          error: 'Cross-origin requests are not allowed.',
          code: 'CROSS_ORIGIN_REJECTED',
        });
      }

      if (env.SCAN_RATE_LIMITER) {
        const clientKey = request.headers.get('cf-connecting-ip') ?? 'unknown';
        const { success } = await env.SCAN_RATE_LIMITER.limit({ key: clientKey });
        if (!success) {
          emitLog('scan_rejected', 429, 'RATE_LIMITED');
          return jsonResponse(429, {
            error: 'Too many scan requests. Wait a moment and retry.',
            code: 'RATE_LIMITED',
          });
        }
      }

      const authHeader = request.headers.get('authorization') ?? '';
      const authMatch = BEARER_KEY_REGEX.exec(authHeader);
      if (!authMatch) {
        emitLog('scan_rejected', 401, 'MISSING_OR_INVALID_AUTH');
        return jsonResponse(401, {
          error: 'Missing or invalid Mistral API key.',
          code: 'MISSING_OR_INVALID_AUTH',
        });
      }
      const apiKey = authMatch[1];

      const bodyResult = await readBodyWithLimit(request, MAX_BODY_BYTES);
      if (!bodyResult.ok) {
        emitLog('scan_rejected', bodyResult.status, bodyResult.code);
        return jsonResponse(bodyResult.status, {
          error: bodyResult.error,
          code: bodyResult.code,
        });
      }

      let payload: unknown;
      try {
        payload = JSON.parse(bodyResult.text);
      } catch {
        emitLog('scan_rejected', 400, 'INVALID_JSON');
        return jsonResponse(400, {
          error: 'Invalid JSON request body.',
          code: 'INVALID_JSON',
        });
      }

      if (!payload || typeof payload !== 'object') {
        emitLog('scan_rejected', 400, 'INVALID_PAYLOAD');
        return jsonResponse(400, {
          error: 'Invalid request payload.',
          code: 'INVALID_PAYLOAD',
        });
      }

      const { model, image, tags, today } = payload as {
        model?: unknown;
        image?: unknown;
        tags?: unknown;
        today?: unknown;
      };

      if (typeof model !== 'string' || !MISTRAL_MODEL_REGEX.test(model)) {
        emitLog('scan_rejected', 400, 'INVALID_MODEL');
        return jsonResponse(400, {
          error: 'Invalid Mistral model ID.',
          code: 'INVALID_MODEL',
        });
      }
      loggedModel = model;

      if (typeof image !== 'string' || !IMAGE_DATA_URL_REGEX.test(image)) {
        emitLog('scan_rejected', 400, 'INVALID_IMAGE');
        return jsonResponse(400, {
          error: 'Image must be a base64 JPEG, PNG, or WebP data URL.',
          code: 'INVALID_IMAGE',
        });
      }

      const safeTags = sanitizeTags(tags);
      const safeToday = isValidIsoDate(today) ? today : undefined;

      const messages = [
        { role: 'system', content: buildSystemPrompt(safeTags, safeToday) },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Extract all receipt totals from this photo as JSON.',
            },
            {
              type: 'image_url',
              image_url: image,
            },
          ],
        },
      ];

      const sendMistralRequest = async (compatFallback: boolean): Promise<Response> => {
        const remainingTimeoutMs = Math.max(
          5_000,
          timeoutMs - Math.max(0, nowFn() - startMs)
        );
        return fetchFn(MISTRAL_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(
            buildMistralRequestBody(model, messages, compatFallback)
          ),
          signal: AbortSignal.timeout(remainingTimeoutMs),
        });
      };

      let upstreamResponse: Response;
      try {
        upstreamResponse = await sendMistralRequest(false);
      } catch (err) {
        if (isTimeoutError(err)) {
          emitLog('scan_error', 504, 'TIMEOUT');
          return jsonResponse(504, {
            error: 'Scan timed out. Retry with a clearer or smaller photo.',
            code: 'TIMEOUT',
          });
        }
        emitLog('scan_error', 502, 'UPSTREAM_NETWORK_ERROR');
        return jsonResponse(502, {
          error: 'Unable to reach Mistral API.',
          code: 'UPSTREAM_NETWORK_ERROR',
        });
      }

      if (!upstreamResponse.ok) {
        let upStatus = upstreamResponse.status;
        if (upStatus === 400 || upStatus === 404 || upStatus === 422) {
          let errorInfo = await inspectUpstreamError(upstreamResponse, apiKey);
          if (errorInfo.shouldRetryCompat) {
            emitLog('scan_compat_retry', upStatus, 'COMPAT_FALLBACK', {
              upstreamStatus: upStatus,
            });
            try {
              upstreamResponse = await sendMistralRequest(true);
            } catch (err) {
              if (isTimeoutError(err)) {
                emitLog('scan_error', 504, 'TIMEOUT');
                return jsonResponse(504, {
                  error: 'Scan timed out. Retry with a clearer or smaller photo.',
                  code: 'TIMEOUT',
                });
              }
              emitLog('scan_error', 502, 'UPSTREAM_NETWORK_ERROR');
              return jsonResponse(502, {
                error: 'Unable to reach Mistral API.',
                code: 'UPSTREAM_NETWORK_ERROR',
              });
            }
            if (!upstreamResponse.ok) {
              upStatus = upstreamResponse.status;
              if (upStatus === 400 || upStatus === 404 || upStatus === 422) {
                errorInfo = await inspectUpstreamError(upstreamResponse, apiKey);
              } else if (upStatus === 401 || upStatus === 403) {
                emitLog('scan_error', 401, 'INVALID_API_KEY');
                return jsonResponse(401, {
                  error: 'Invalid Mistral API key.',
                  code: 'INVALID_API_KEY',
                });
              } else if (upStatus === 429) {
                emitLog('scan_error', 429, 'UPSTREAM_RATE_LIMIT');
                return jsonResponse(429, {
                  error: 'Mistral rate limit reached. Wait and retry.',
                  code: 'UPSTREAM_RATE_LIMIT',
                });
              } else {
                emitLog('scan_error', 502, 'UPSTREAM_ERROR');
                return jsonResponse(502, {
                  error: 'Mistral API returned an error. Retry shortly.',
                  code: 'UPSTREAM_ERROR',
                });
              }
            }
          }
          if (!upstreamResponse.ok) {
            emitLog('scan_error', 400, 'UPSTREAM_BAD_REQUEST', {
              upstreamStatus: upStatus,
            });
            return jsonResponse(400, {
              error: errorInfo.safeReason
                ? `Mistral rejected request (${upStatus}): ${errorInfo.safeReason}`
                : `Mistral rejected the model or image (${upStatus}).`,
              code: 'UPSTREAM_BAD_REQUEST',
            });
          }
        } else if (upStatus === 401 || upStatus === 403) {
          emitLog('scan_error', 401, 'INVALID_API_KEY');
          return jsonResponse(401, {
            error: 'Invalid Mistral API key.',
            code: 'INVALID_API_KEY',
          });
        } else if (upStatus === 429) {
          emitLog('scan_error', 429, 'UPSTREAM_RATE_LIMIT');
          return jsonResponse(429, {
            error: 'Mistral rate limit reached. Wait and retry.',
            code: 'UPSTREAM_RATE_LIMIT',
          });
        } else {
          emitLog('scan_error', 502, 'UPSTREAM_ERROR');
          return jsonResponse(502, {
            error: 'Mistral API returned an error. Retry shortly.',
            code: 'UPSTREAM_ERROR',
          });
        }
      }

      let upstreamJson: unknown;
      try {
        upstreamJson = await upstreamResponse.json();
      } catch {
        emitLog('scan_error', 502, 'UPSTREAM_INVALID_JSON');
        return jsonResponse(502, {
          error: 'Mistral returned invalid JSON.',
          code: 'UPSTREAM_INVALID_JSON',
        });
      }

      const { text: assistantText, finishReason } =
        extractAssistantResult(upstreamJson);
      if (!assistantText) {
        if (finishReason === 'length') {
          emitLog('scan_error', 502, 'TRUNCATED_MODEL_OUTPUT', {
            finishReason,
            outputShape: 'empty_truncated',
          });
          return jsonResponse(502, {
            error:
              'Model response was cut off while reasoning. Retry with a clearer photo.',
            code: 'TRUNCATED_MODEL_OUTPUT',
          });
        }
        emitLog('scan_error', 502, 'EMPTY_MODEL_OUTPUT', {
          finishReason,
          outputShape: 'empty',
        });
        return jsonResponse(502, {
          error: 'Model returned an empty response.',
          code: 'EMPTY_MODEL_OUTPUT',
        });
      }

      const parsedResult = parseEntriesFromAssistantText(assistantText);
      if (!parsedResult.ok) {
        if (finishReason === 'length') {
          emitLog('scan_error', 502, 'TRUNCATED_MODEL_OUTPUT', {
            finishReason,
            outputShape: parsedResult.shape,
          });
          return jsonResponse(502, {
            error: 'Model response was cut off. Retry with a clearer photo.',
            code: 'TRUNCATED_MODEL_OUTPUT',
          });
        }
        emitLog('scan_error', 502, 'INVALID_MODEL_OUTPUT', {
          finishReason,
          outputShape: parsedResult.shape,
        });
        return jsonResponse(502, {
          error: 'Model response could not be parsed as receipt entries.',
          code: 'INVALID_MODEL_OUTPUT',
        });
      }

      emitLog('scan_success', 200);
      return jsonResponse(200, { entries: parsedResult.entries });
    },
  };
}

export default createWorkerHandler();
