// PLUMB — A2A v1.0 errors carry a google.rpc.ErrorInfo in error.data (a2a-itk CORE-ERR-007).
// v0.3 requests must stay byte-identical: no `data` field at all.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

const PORT = 9144;
const BASE = `http://localhost:${PORT}`;
let http: Server;

beforeAll(() => {
  const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port: PORT, name: 'a2a-error-info-test' });
  const app = express();
  s.setupApp(app);
  http = app.listen(PORT);
});

afterAll(() => {
  http?.close();
});

async function rpc(method: string, params: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { res, body: (await res.json()) as any };
}

describe('GetTask on an unknown id', () => {
  it('A2A-Version 1.0: error.data carries an ErrorInfo with reason TASK_NOT_FOUND', async () => {
    const { res, body } = await rpc('GetTask', { id: 'nope' }, { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32001);
    expect(body.error.data).toEqual([
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TASK_NOT_FOUND', domain: 'a2a-protocol.org' },
    ]);
  });

  it('no A2A-Version header (v0.3): no data field at all', async () => {
    const { res, body } = await rpc('tasks/get', { id: 'nope' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32001);
    expect(body.error.data).toBeUndefined();
  });

  it('A2A-Version 0.3 explicit: no data field at all', async () => {
    const { res, body } = await rpc('tasks/get', { id: 'nope' }, { 'A2A-Version': '0.3' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32001);
    expect(body.error.data).toBeUndefined();
  });
});

describe('an unsupported A2A-Version', () => {
  it('carries an ErrorInfo with reason VERSION_NOT_SUPPORTED', async () => {
    const { res, body } = await rpc('GetTask', { id: 't0' }, { 'A2A-Version': '9.9' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32009);
    expect(body.error.data).toEqual([
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VERSION_NOT_SUPPORTED', domain: 'a2a-protocol.org' },
    ]);
  });
});

describe('a -32602 invalid-params error', () => {
  it('gets no data: ErrorInfo is for A2A-specific codes only', async () => {
    const { res, body } = await rpc('ListTasks', { pageSize: 0 }, { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32602);
    expect(body.error.data).toBeUndefined();
  });
});
