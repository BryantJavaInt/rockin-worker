// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Bryant Giorgini

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ensureOk,
  fetchWithRetries,
  HttpError,
  readRateLimitResetMs,
  readRetryAfterMs,
} from './client.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('readRetryAfterMs', () => {
  it('parses delta-seconds', () => {
    const response = new Response(null, { headers: { 'Retry-After': '30' } });
    expect(readRetryAfterMs(response)).toBe(30_000);
  });

  it('parses an HTTP-date', () => {
    const future = new Date(Date.now() + 8_000);
    const response = new Response(null, { headers: { 'Retry-After': future.toUTCString() } });
    expect(readRetryAfterMs(response)).toBeGreaterThan(6_000);
  });

  it('returns null when the header is absent', () => {
    expect(readRetryAfterMs(new Response(null))).toBeNull();
  });
});

describe('fetchWithRetries', () => {
  it('times out a response whose body stalls after the headers', async () => {
    // Headers arrive, then the body never finishes: without a timeout on the body, every
    // caller's response.json() would hang for good.
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetchWithRetries(`http://127.0.0.1:${port}/`, {
        timeoutMs: 200,
        maxAttempts: 1,
      });
      await expect(response.json()).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 3_000);

  it('returns immediately on a 200, without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await fetchWithRetries('https://example.com');

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a non-retryable status (404)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await fetchWithRetries('https://example.com', { maxAttempts: 3 });

    expect(response.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a retryable status (500) then succeeds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = fetchWithRetries('https://example.com', { maxAttempts: 3 });
    await vi.runAllTimersAsync();
    const response = await promise;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('honors Retry-After instead of the generic backoff window', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = fetchWithRetries('https://example.com', { maxAttempts: 3 });
    // The generic backoff for attempt 1 is >= 1000ms; Retry-After here is
    // exactly 1000ms. Advancing just past it should already resolve.
    await vi.advanceTimersByTimeAsync(1_001);
    const response = await promise;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns the last bad response once attempts are exhausted, without throwing', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = fetchWithRetries('https://example.com', { maxAttempts: 2 });
    await vi.runAllTimersAsync();
    const response = await promise;

    expect(response.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries a thrown network error then succeeds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const promise = fetchWithRetries('https://example.com', { maxAttempts: 3 });
    await vi.runAllTimersAsync();
    const response = await promise;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts a hung request after timeoutMs and retries', async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      callCount++;
      if (callCount === 1) {
        // Never resolves on its own — only reacts to the abort signal,
        // simulating a connection that hangs.
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('This operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return Promise.resolve(new Response('ok', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const promise = fetchWithRetries('https://example.com', { maxAttempts: 2, timeoutMs: 5_000 });
    await vi.runAllTimersAsync();
    const response = await promise;

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rethrows the network error once attempts are exhausted', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);

    const promise = fetchWithRetries('https://example.com', { maxAttempts: 2 });
    const expectation = expect(promise).rejects.toThrow('fetch failed');
    await vi.runAllTimersAsync();
    await expectation;

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('ensureOk', () => {
  it('passes a successful response through untouched', async () => {
    const response = new Response('ok', { status: 200 });

    expect(await ensureOk(response, 'Test API')).toBe(response);
  });

  it('throws a typed HttpError carrying the status and a body excerpt', async () => {
    const response = new Response('rate limited, slow down', { status: 429 });

    const error = await ensureOk(response, 'Test API').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 429 });
    expect((error as Error).message).toMatch(/Test API responded 429: rate limited/);
  });
});

const inSeconds = (s: number) => String(Math.ceil(Date.now() / 1000) + s);
const limited = (status: number, resetInSeconds: number) =>
  new Response(null, {
    status,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': inSeconds(resetInSeconds) },
  });

describe('rate limits', () => {
  it('readRateLimitResetMs reads the reset window only when the quota is exhausted', () => {
    expect(readRateLimitResetMs(limited(403, 10))).toBeGreaterThan(8_000);
    expect(
      readRateLimitResetMs(
        new Response(null, {
          headers: { 'x-ratelimit-remaining': '42', 'x-ratelimit-reset': inSeconds(10) },
        }),
      ),
    ).toBeNull();
    expect(readRateLimitResetMs(new Response(null))).toBeNull();
    expect(
      readRateLimitResetMs(
        new Response(null, {
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'soon' },
        }),
      ),
    ).toBeNull();
  });

  it('waits out a GitHub primary rate limit (403 + X-RateLimit-Reset) and retries', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(limited(403, 2))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const promise = fetchWithRetries('https://example.com');
    await vi.advanceTimersByTimeAsync(3_100);

    expect((await promise).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry an ordinary 403 (permissions), only a rate-limited one', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    expect((await fetchWithRetries('https://example.com')).status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up immediately when the server asks for longer than maxRetryWaitMs', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await fetchWithRetries('https://example.com', { maxAttempts: 5 });

    expect(response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no sleeping for an hour
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('giving up'));
  });

  it('gives up when the rate-limit window resets too far away, and honors a raised limit', async () => {
    const fetchMock = vi.fn().mockResolvedValue(limited(403, 1800));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await fetchWithRetries('https://example.com');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(limited(403, 1800))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const promise = fetchWithRetries('https://example.com', { maxRetryWaitMs: 3_600_000 });
    await vi.advanceTimersByTimeAsync(1_801_000);

    expect((await promise).status).toBe(200);
  });
});
