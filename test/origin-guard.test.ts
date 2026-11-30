// PLUMB — Origin-check middleware (ahead of /a2a/* mounts)
// No Origin header (curl, same-process clients) passes through. A disallowed
// cross-origin request (browser, DNS rebinding) is rejected before the JSON-RPC handler.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

const PORT = 9142;
const BASE = `http://localhost:${PORT}`;
let http: Server;

async function rpc(headers: Record<string, string> = {}) {
  return fetch(`${BASE}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/list', params: {} }),
  });
}

beforeAll(() => {
  const s = createPlumbServer({
    adapter: new EchoAdapter(),
    cli: 'cat',
    port: PORT,
    name: 'origin-guard-test',
    allowedOrigins: ['https://trusted.example'],
  });
  const app = express();
  s.setupApp(app);
  http = app.listen(PORT);
});

afterAll(() => {
  http?.close();
});

describe('Origin-check middleware', () => {
  it('passes through requests with no Origin header', async () => {
    const res = await rpc();
    expect(res.status).not.toBe(403);
  });

  it('passes through requests from an allowlisted Origin', async () => {
    const res = await rpc({ Origin: 'https://trusted.example' });
    expect(res.status).not.toBe(403);
  });

  it('rejects requests from an Origin not on the allowlist', async () => {
    const res = await rpc({ Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.error.message).toBe('Origin not allowed');
  });
});
