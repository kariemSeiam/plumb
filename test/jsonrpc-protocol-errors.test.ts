// PLUMB — JSON-RPC binding: protocol errors answer HTTP 200 with an error body.
// Mirrors a2a-itk conformance scenarios VER-NEG-001, JSONRPC-ERR-002, CORE-SEND-001.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

const PORT = 9142;
const BASE = `http://localhost:${PORT}`;
let http: Server;
let store: ReturnType<typeof createPlumbServer>['taskStore'];

beforeAll(() => {
  const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port: PORT, name: 'jsonrpc-err-test' });
  store = s.taskStore;
  const app = express();
  s.setupApp(app);
  http = app.listen(PORT);
});

afterAll(() => {
  http?.close();
});

async function rawPost(body: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
  return { res, text: await res.text() };
}

async function rpc(method: string, params: unknown, headers: Record<string, string> = {}) {
  const { res, text } = await rawPost(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), headers);
  return { res, body: JSON.parse(text) as any };
}

describe('unsupported A2A-Version', () => {
  it('answers HTTP 200 with error.code -32009', async () => {
    const { res, body } = await rpc('GetTask', { id: 't0' }, { 'A2A-Version': '9.9' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32009);
  });
});

describe('malformed JSON body', () => {
  it('answers HTTP 200, JSON content-type, error.code -32700, id null', async () => {
    const { res, text } = await rawPost('{bad');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = JSON.parse(text);
    expect(body.error.code).toBe(-32700);
    expect(body.id).toBeNull();
  });
});

describe('send without messageId', () => {
  it('v1.0 SendMessage with no messageId returns a result, and one is generated', async () => {
    const { body } = await rpc('SendMessage', {
      message: { role: 'ROLE_USER', parts: [{ text: 'hi' }] },
    }, { 'A2A-Version': '1.0' });
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
    const taskId = body.result.message.taskId;
    const task = store.list().find((t: any) => t.id === taskId);
    expect(task?.history?.[0].messageId).toBeTruthy();
  });

  it('v0.3 message/send with no messageId returns a result, and one is generated', async () => {
    const { body } = await rpc('message/send', {
      message: { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'hi' }] },
    });
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
    const taskId = (body.result as any).taskId;
    const task = store.list().find((t: any) => t.id === taskId);
    expect(task?.history?.[0].messageId).toBeTruthy();
  });
});

describe('send with an explicit messageId', () => {
  it('keeps exactly that id', async () => {
    const { body } = await rpc('SendMessage', {
      message: { messageId: 'keep-me', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
    }, { 'A2A-Version': '1.0' });
    expect(body.error).toBeUndefined();
    const taskId = body.result.message.taskId;
    const task = store.list().find((t: any) => t.id === taskId);
    expect(task?.history?.[0].messageId).toBe('keep-me');
  });
});
