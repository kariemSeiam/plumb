// PLUMB — A2A v1.0 ContentTypeNotSupported shorthand: the bare token "text" (any
// case) must be accepted like "text/plain", and configuration.accepted_output_modes
// (the ProtoJSON spelling) must be read just like acceptedOutputModes.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

const PORT = 9146;
const BASE = `http://localhost:${PORT}`;
let http: Server;
let store: ReturnType<typeof createPlumbServer>['taskStore'];

beforeAll(() => {
  const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port: PORT, name: 'a2a-content-type-shorthand-test' });
  store = s.taskStore;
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

function sendMessageParams(configuration: Record<string, unknown>) {
  const message = { role: 'user', parts: [{ text: 'hi' }] };
  return { message, configuration };
}

describe('SendMessage with the bare "text" shorthand', () => {
  it('["text"]: accepted, a task is created', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendMessage', sendMessageParams({ acceptedOutputModes: ['text'] }), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
    expect(store.list().length).toBe(before + 1);
  });

  it('["TEXT"]: accepted, a task is created', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendMessage', sendMessageParams({ acceptedOutputModes: ['TEXT'] }), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
    expect(store.list().length).toBe(before + 1);
  });

  it('["image/png", "text"]: accepted, a task is created', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendMessage', sendMessageParams({ acceptedOutputModes: ['image/png', 'text'] }), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
    expect(store.list().length).toBe(before + 1);
  });
});

describe('SendMessage with configuration.accepted_output_modes (the snake_case spelling)', () => {
  it('["image/png"]: still -32005, no task created', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendMessage', sendMessageParams({ accepted_output_modes: ['image/png'] }), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32005);
    expect(store.list().length).toBe(before);
  });
});

describe('SendMessage with configuration.acceptedOutputModes that still excludes text', () => {
  it('["image/png"]: still -32005, no task created', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendMessage', sendMessageParams({ acceptedOutputModes: ['image/png'] }), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32005);
    expect(store.list().length).toBe(before);
  });
});
