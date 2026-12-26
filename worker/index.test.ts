import { describe, expect, it, vi } from 'vitest';
import {
  createWorkerHandler,
  MAX_BODY_BYTES,
  MISTRAL_MAX_TOKENS,
  type Env,
} from './index';

const TEST_ORIGIN = 'https://runway.example';
const TEST_KEY = 'sk-test-secret-key-12345678';
const VALID_IMAGE = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

function makeEnv(overrides?: Partial<Env>): {
  env: Env;
  assetFetch: ReturnType<typeof vi.fn>;
} {
  const assetFetch = vi.fn(async () => new Response('asset', { status: 200 }));
  return {
    env: {
      ASSETS: { fetch: assetFetch },
      ...overrides,
    },
    assetFetch,
  };
}

function makeScanRequest(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {}
): Request {
  const defaultHeaders: Record<string, string> = {
    Origin: TEST_ORIGIN,
    'Sec-Fetch-Site': 'same-origin',
    Authorization: `Bearer ${TEST_KEY}`,
    'Content-Type': 'application/json',
    ...headers,
  };
  return new Request(`${TEST_ORIGIN}/api/scan-receipt`, {
    method: 'POST',
    headers: defaultHeaders,
    body,
    // Required by Node/undici when passing a ReadableStream body
    duplex: 'half',
  } as RequestInit);
}

describe('worker /api/scan-receipt', () => {
  it('routes non-/api/* requests to ASSETS and returns JSON 404 for unknown /api/*', async () => {
    const { env, assetFetch } = makeEnv();
    const handler = createWorkerHandler();

    const assetRes = await handler.fetch(new Request(`${TEST_ORIGIN}/cockpit`), env);
    expect(assetRes.status).toBe(200);
    expect(assetFetch).toHaveBeenCalledTimes(1);

    assetFetch.mockClear();
    const unknownRes = await handler.fetch(new Request(`${TEST_ORIGIN}/api/nope`), env);
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.headers.get('cache-control')).toBe('no-store');
    expect(unknownRes.headers.get('content-type')).toContain('application/json');
    expect(assetFetch).not.toHaveBeenCalled();
  });

  it('rejects non-POST methods with 405 and Allow: POST', async () => {
    const { env } = makeEnv();
    const handler = createWorkerHandler();

    const res = await handler.fetch(
      new Request(`${TEST_ORIGIN}/api/scan-receipt`, { method: 'GET' }),
      env
    );
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('enforces same-origin and never sends wildcard CORS headers', async () => {
    const { env } = makeEnv();
    const handler = createWorkerHandler();

    const crossOrigin = await handler.fetch(
      makeScanRequest(JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE }), {
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
      }),
      env
    );
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get('access-control-allow-origin')).toBeNull();

    const missingHeaders = await handler.fetch(
      new Request(`${TEST_ORIGIN}/api/scan-receipt`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE }),
      }),
      env
    );
    expect(missingHeaders.status).toBe(403);
  });

  it('enforces rate limiter binding when configured', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const { env } = makeEnv({ SCAN_RATE_LIMITER: { limit } });
    const handler = createWorkerHandler();

    const res = await handler.fetch(
      makeScanRequest(JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE })),
      env
    );
    expect(res.status).toBe(429);
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it('rejects missing or malformed Authorization header with 401', async () => {
    const { env } = makeEnv();
    const handler = createWorkerHandler();

    const res = await handler.fetch(
      makeScanRequest(JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE }), {
        Authorization: 'Basic abc12345',
      }),
      env
    );
    expect(res.status).toBe(401);
  });

  it('fast-rejects Content-Length > 2 MB and aborts oversized streams', async () => {
    const { env } = makeEnv();
    const handler = createWorkerHandler();

    const fastRes = await handler.fetch(
      makeScanRequest('{}', {
        'Content-Length': String(MAX_BODY_BYTES + 1),
      }),
      env
    );
    expect(fastRes.status).toBe(413);

    let pulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(600_000));
        if (pulled > 10) controller.close();
      },
    });
    const streamRes = await handler.fetch(makeScanRequest(hugeStream), env);
    expect(streamRes.status).toBe(413);
    expect(pulled).toBeLessThanOrEqual(5);
  });

  it('validates model allowlist and image data URL format', async () => {
    const { env } = makeEnv();
    const handler = createWorkerHandler();

    const badModel = await handler.fetch(
      makeScanRequest(JSON.stringify({ model: '../evil model', image: VALID_IMAGE })),
      env
    );
    expect(badModel.status).toBe(400);

    const badImage = await handler.fetch(
      makeScanRequest(
        JSON.stringify({
          model: 'mistral-5-flash',
          image: 'data:image/svg+xml;base64,PHN2Zz4=',
        })
      ),
      env
    );
    expect(badImage.status).toBe(400);
  });

  it('forwards valid scan to Mistral, strips markdown fences, and never logs secrets', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sent.model).toBe('mistral-5-flash');
      expect(sent.reasoning_effort).toBe('low');
      expect(sent.temperature).toBeUndefined();
      expect(sent.max_tokens).toBe(MISTRAL_MAX_TOKENS);
      expect(sent.response_format).toMatchObject({
        type: 'json_schema',
        json_schema: {
          name: 'receipt_entries',
          strict: true,
        },
      });
      const messages = sent.messages as Array<{ role: string; content: string }>;
      expect(messages[0].content).toContain('AFTER all discounts');
      expect(messages[0].content).toContain('ส่วนลด');
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '```json\n{"entries":[{"amount":145,"note":"Pad Thai","date":"2026-12-25","tags":["Food"],"currency":"THB"}]}\n```',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const { env } = makeEnv();
    const handler = createWorkerHandler({
      fetchFn,
      logFn: (entry) => logs.push(entry),
    });

    const res = await handler.fetch(
      makeScanRequest(
        JSON.stringify({
          model: 'mistral-5-flash',
          image: VALID_IMAGE,
          tags: ['Food', 'Coffee'],
          today: '2026-12-25',
        })
      ),
      env
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const data = (await res.json()) as { entries: Array<{ amount: number }> };
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0].amount).toBe(145);

    const logText = JSON.stringify(logs);
    expect(logText).not.toContain(TEST_KEY);
    expect(logText).not.toContain(VALID_IMAGE);
    expect(logText).not.toContain('Pad Thai');
  });

  it('maps upstream 401, 429, timeout (504), and invalid output (502)', async () => {
    const { env } = makeEnv();

    const makeWithFetch = (fetchFn: typeof fetch) =>
      createWorkerHandler({ fetchFn, logFn: () => undefined });

    const reqBody = JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE });

    const r401 = await makeWithFetch(async () => new Response('unauthorized', { status: 401 })).fetch(
      makeScanRequest(reqBody),
      env
    );
    expect(r401.status).toBe(401);

    const r429 = await makeWithFetch(async () => new Response('rate limited', { status: 429 })).fetch(
      makeScanRequest(reqBody),
      env
    );
    expect(r429.status).toBe(429);

    const rTimeout = await makeWithFetch(async () => {
      const err = new Error('Timed out');
      err.name = 'TimeoutError';
      throw err;
    }).fetch(makeScanRequest(reqBody), env);
    expect(rTimeout.status).toBe(504);

    const r404 = await makeWithFetch(
      async () =>
        new Response(
          JSON.stringify({ message: `Invalid model: mistral-5-flash ${TEST_KEY}` }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
    ).fetch(makeScanRequest(reqBody), env);
    expect(r404.status).toBe(400);
    const r404Json = (await r404.json()) as { error: string };
    expect(r404Json.error).toContain('(404)');
    expect(r404Json.error).toContain('Invalid model: mistral-5-flash');
    expect(r404Json.error).not.toContain(TEST_KEY);

    const rBadOutput = await makeWithFetch(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    ).fetch(makeScanRequest(reqBody), env);
    expect(rBadOutput.status).toBe(502);
  });

  it('handles single object, bare array, thinking chunks, prose-wrapped JSON, and truncation', async () => {
    const { env } = makeEnv();
    const reqBody = JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE });

    const runWith = async (payload: unknown) => {
      const handler = createWorkerHandler({
        fetchFn: async () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        logFn: () => undefined,
      });
      return handler.fetch(makeScanRequest(reqBody), env);
    };

    const singleObj = await runWith({
      choices: [
        {
          message: {
            content: JSON.stringify({
              amount: 55,
              note: 'Tea',
              date: '2026-12-25',
              tags: ['Coffee', 'Food'],
              currency: 'THB',
            }),
          },
        },
      ],
    });
    expect(singleObj.status).toBe(200);
    const singleJson = (await singleObj.json()) as {
      entries: Array<{ tags?: string[] }>;
    };
    expect(singleJson.entries).toHaveLength(1);
    expect(singleJson.entries[0].tags).toEqual(['Coffee', 'Food']);

    const bareArray = await runWith({
      choices: [
        {
          message: {
            content: [
              { type: 'thinking', text: 'Ignore this thinking text' },
              {
                type: 'text',
                text: 'Here is JSON: [{"amount":90,"note":"BTS","date":null,"tag":"Transit","currency":"THB"}]',
              },
            ],
          },
        },
      ],
    });
    expect(bareArray.status).toBe(200);
    const bareJson = (await bareArray.json()) as {
      entries: Array<{ tag?: string }>;
    };
    expect(bareJson.entries).toHaveLength(1);
    expect(bareJson.entries[0].tag).toBe('Transit');

    const altKey = await runWith({
      choices: [
        {
          message: {
            content: JSON.stringify({
              receipts: [{ amount: 210, note: 'Dinner', date: '2026-12-25', tag: 'Food', currency: 'THB' }],
            }),
          },
        },
      ],
    });
    expect(altKey.status).toBe(200);
    expect(((await altKey.json()) as { entries: unknown[] }).entries).toHaveLength(1);

    const truncated = await runWith({
      choices: [
        {
          finish_reason: 'length',
          message: { content: '{"entries":[{"amount":120' },
        },
      ],
    });
    expect(truncated.status).toBe(502);
    expect(((await truncated.json()) as { code: string }).code).toBe(
      'TRUNCATED_MODEL_OUTPUT'
    );
  });

  it('sends temperature=0 and top_p=1 for non-Mistral-5 models without reasoning_effort', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sent.model).toBe('mistral-small-2603');
      expect(sent.temperature).toBe(0);
      expect(sent.top_p).toBe(1);
      expect(sent.max_tokens).toBe(MISTRAL_MAX_TOKENS);
      expect(sent.reasoning_effort).toBeUndefined();
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"entries":[]}' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const { env } = makeEnv();
    const handler = createWorkerHandler({ fetchFn, logFn: () => undefined });
    const res = await handler.fetch(
      makeScanRequest(
        JSON.stringify({ model: 'mistral-small-2603', image: VALID_IMAGE })
      ),
      env
    );
    expect(res.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('classifies thinking-only length truncation as TRUNCATED_MODEL_OUTPUT and strips inline <think> blocks', async () => {
    const { env } = makeEnv();
    const reqBody = JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE });

    const thinkingTruncated = createWorkerHandler({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content: [{ type: 'thinking', text: 'still reasoning...' }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
      logFn: () => undefined,
    });
    const truncRes = await thinkingTruncated.fetch(makeScanRequest(reqBody), env);
    expect(truncRes.status).toBe(502);
    expect(((await truncRes.json()) as { code: string }).code).toBe(
      'TRUNCATED_MODEL_OUTPUT'
    );

    const thinkTagHandler = createWorkerHandler({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '<think>Draft {"entries": bad}</think>\n{"entries":[{"amount":89,"note":"Khao Man Gai","date":"2026-12-26","tag":"Food","currency":"THB"}]}',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
      logFn: () => undefined,
    });
    const tagRes = await thinkTagHandler.fetch(makeScanRequest(reqBody), env);
    expect(tagRes.status).toBe(200);
    const tagJson = (await tagRes.json()) as { entries: Array<{ amount: number; note: string }> };
    expect(tagJson.entries).toHaveLength(1);
    expect(tagJson.entries[0].amount).toBe(89);
  });

  it('retries once with universal json_object payload on 422 param/schema error, and does not retry on 404', async () => {
    const { env } = makeEnv();
    const reqBody = JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE });

    const retryCalls: Array<Record<string, unknown>> = [];
    const retryHandler = createWorkerHandler({
      fetchFn: async (_input, init) => {
        const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        retryCalls.push(sent);
        if (retryCalls.length === 1) {
          return new Response(
            JSON.stringify({
              detail: [{ msg: 'Unsupported parameter: reasoning_effort / json_schema' }],
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '{"entries":[{"amount":65,"note":"Iced Coffee","date":"2026-12-26","tag":"Coffee","currency":"THB"}]}',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
      logFn: () => undefined,
    });
    const retryRes = await retryHandler.fetch(makeScanRequest(reqBody), env);
    expect(retryRes.status).toBe(200);
    expect(retryCalls).toHaveLength(2);
    expect(retryCalls[1].response_format).toEqual({ type: 'json_object' });
    expect(retryCalls[1].reasoning_effort).toBeUndefined();
    expect(retryCalls[1].temperature).toBeUndefined();

    const noRetryFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ message: 'Invalid model' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const noRetryHandler = createWorkerHandler({
      fetchFn: noRetryFetch,
      logFn: () => undefined,
    });
    const r404 = await noRetryHandler.fetch(makeScanRequest(reqBody), env);
    expect(r404.status).toBe(400);
    expect(noRetryFetch).toHaveBeenCalledTimes(1);
  });

  it('preserves long upstream error messages with error code and detail loc while redacting API key', async () => {
    const { env } = makeEnv();
    const reqBody = JSON.stringify({ model: 'mistral-5-flash', image: VALID_IMAGE });

    const longDetail =
      'Invalid request parameter value provided for this model endpoint because strict validation rejected the field alongside additional schema constraints and key leakage check';
    const detailHandler = createWorkerHandler({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            detail: [
              {
                loc: ['body', 'reasoning_effort'],
                msg: `${longDetail} ${TEST_KEY}`,
              },
            ],
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        ),
      logFn: () => undefined,
    });
    const detailRes = await detailHandler.fetch(makeScanRequest(reqBody), env);
    expect(detailRes.status).toBe(400);
    const detailJson = (await detailRes.json()) as { error: string };
    expect(detailJson.error).toContain('body.reasoning_effort:');
    expect(detailJson.error).toContain(longDetail);
    expect(detailJson.error).toContain('[redacted]');
    expect(detailJson.error).not.toContain(TEST_KEY);
    expect(detailJson.error.length).toBeGreaterThan(200);

    const longMsg = `${'x'.repeat(180)} tail-marker`;
    const codeHandler = createWorkerHandler({
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            code: 3054,
            message: longMsg,
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        ),
      logFn: () => undefined,
    });
    const codeRes = await codeHandler.fetch(makeScanRequest(reqBody), env);
    expect(codeRes.status).toBe(400);
    const codeJson = (await codeRes.json()) as { error: string };
    expect(codeJson.error).toContain('[code 3054]');
    expect(codeJson.error).toContain('tail-marker');
  });
});
