// PLUMB — push notification SSRF guard
// A caller-supplied pushNotificationConfig.url must not be able to reach
// loopback/private/link-local/metadata addresses, or hand off to one via a
// redirect, or slip through via DNS rebinding between save and delivery.

import { describe, it, expect, afterEach } from 'bun:test';
import type { Task } from '@a2a-js/sdk';
import { assertSafePushUrl, GuardedPushStore, GuardedPushSender } from '../src/core/push-guard.ts';

afterEach(() => {
  delete process.env.PLUMB_PUSH_ALLOW_HTTP;
  delete process.env.PLUMB_PUSH_ALLOW_PRIVATE;
});

describe('assertSafePushUrl', () => {
  const unsafe = [
    'http://169.254.169.254/x',
    'https://127.0.0.1/',
    'https://10.0.0.5/',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::127.0.0.1]/', // IPv4-compatible IPv6
    'https://100.64.0.1/', // 100.64.0.0/10 CGNAT
    'https://192.0.0.5/', // 192.0.0.0/24
    'https://198.18.0.1/', // 198.18.0.0/15
    'https://224.0.0.1/', // 224.0.0.0/4 multicast
    'https://255.255.255.255/', // limited broadcast
    'http://example.com/', // non-https
    'ftp://x/',
  ];

  for (const url of unsafe) {
    it(`rejects ${url}`, async () => {
      await expect(assertSafePushUrl(url)).rejects.toThrow();
    });
  }

  it('rejects a hostname whose DNS resolves to a private address (rebinding)', async () => {
    const resolve = async () => ['10.1.2.3'];
    await expect(assertSafePushUrl('https://rebind.example/hook', resolve)).rejects.toThrow();
  });

  it('accepts a public https url with a resolver returning a public address', async () => {
    const resolve = async () => ['198.51.100.7'];
    await expect(assertSafePushUrl('https://example.com/hook', resolve)).resolves.toBeUndefined();
  });

  it('PLUMB_PUSH_ALLOW_HTTP=1 accepts http but still rejects a private address', async () => {
    process.env.PLUMB_PUSH_ALLOW_HTTP = '1';
    const resolve = async () => ['198.51.100.7'];
    await expect(assertSafePushUrl('http://example.com/hook', resolve)).resolves.toBeUndefined();
    await expect(assertSafePushUrl('http://127.0.0.1/hook', resolve)).rejects.toThrow();
  });

  it('PLUMB_PUSH_ALLOW_PRIVATE=1 accepts a loopback address', async () => {
    process.env.PLUMB_PUSH_ALLOW_PRIVATE = '1';
    await expect(assertSafePushUrl('https://127.0.0.1/hook')).resolves.toBeUndefined();
  });

  it('without either env var, both http and private are still rejected', async () => {
    await expect(assertSafePushUrl('http://example.com/hook')).rejects.toThrow();
    await expect(assertSafePushUrl('https://127.0.0.1/hook')).rejects.toThrow();
  });
});

describe('GuardedPushStore', () => {
  it('rejects an unsafe config and does not store it', async () => {
    const store = new GuardedPushStore();
    await expect(
      store.save('t1', { id: 'c1', url: 'http://169.254.169.254/steal' }),
    ).rejects.toThrow();
    expect(await store.load('t1')).toEqual([]);
  });

  it('stores a safe config', async () => {
    const store = new GuardedPushStore();
    // IP literal — no DNS lookup needed, keeps the test network-free.
    await store.save('t2', { id: 'c2', url: 'https://198.51.100.7/hook' });
    expect(await store.load('t2')).toEqual([{ id: 'c2', url: 'https://198.51.100.7/hook' }]);
  });
});

describe('GuardedPushSender', () => {
  const task: Task = {
    kind: 'task',
    id: 'tsend',
    contextId: 'ctx',
    status: { state: 'completed', timestamp: '2026-01-01T00:00:00Z' },
  };

  it('does not call fetch for a config whose url fails the pre-send re-check', async () => {
    const store = {
      load: async () => [{ id: 'c1', url: 'http://169.254.169.254/x' }],
      save: async () => {},
      delete: async () => {},
    };
    let called = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => {
      called = true;
      return new Response('ok');
    }, originalFetch) as typeof fetch;
    try {
      const sender = new GuardedPushSender(store);
      await sender.send(task);
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('a delivery failure never logs the url or its query string', async () => {
    const store = {
      load: async () => [{ id: 'c1', url: 'https://198.51.100.7/hook?token=SEKRETTOKEN' }],
      save: async () => {},
      delete: async () => {},
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => {
      throw new Error('failed fetching "https://198.51.100.7/hook?token=SEKRETTOKEN"');
    }, originalFetch) as typeof fetch;
    const originalWrite = process.stderr.write.bind(process.stderr);
    let captured = '';
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : chunk.toString();
      return true;
    }) as typeof process.stderr.write;
    try {
      const sender = new GuardedPushSender(store);
      await sender.send(task);
    } finally {
      globalThis.fetch = originalFetch;
      process.stderr.write = originalWrite;
    }
    expect(captured).not.toContain('SEKRETTOKEN');
    expect(captured).toContain('push_delivery_failed');
    // the line must stay diagnosable: task id, host and a short reason, none of them the url
    expect(captured).toContain(`"taskId":"${task.id}"`);
    expect(captured).toContain('"host":"198.51.100.7"');
    expect(captured).toContain('"reason":"Error"');
  });

  it('a non-2xx reply is logged as HTTP <status> with the host, not the url', async () => {
    const store = {
      load: async () => [{ id: 'c1', url: 'https://198.51.100.7/hook?token=SEKRETTOKEN' }],
      save: async () => {},
      delete: async () => {},
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => new Response('x', { status: 500 }), originalFetch) as typeof fetch;
    const originalWrite = process.stderr.write.bind(process.stderr);
    let captured = '';
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === 'string' ? chunk : chunk.toString();
      return true;
    }) as typeof process.stderr.write;
    try {
      const sender = new GuardedPushSender(store);
      await sender.send(task);
    } finally {
      globalThis.fetch = originalFetch;
      process.stderr.write = originalWrite;
    }
    expect(captured).toContain('"reason":"HTTP 500"');
    expect(captured).toContain('"host":"198.51.100.7"');
    expect(captured).not.toContain('SEKRETTOKEN');
  });

  it('passes redirect: "error" for a safe config', async () => {
    const store = {
      load: async () => [{ id: 'c1', url: 'https://198.51.100.7/hook' }],
      save: async () => {},
      delete: async () => {},
    };
    let seenInit: RequestInit | undefined;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_url: string, init?: RequestInit) => {
      seenInit = init;
      return new Response('ok');
    }, originalFetch) as typeof fetch;
    try {
      const sender = new GuardedPushSender(store);
      await sender.send(task);
      expect(seenInit?.redirect).toBe('error');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
