// PLUMB — A2A v1.0 ContentTypeNotSupported (a2a-itk CORE-ERR-008). plumb's adapters
// answer text/plain only: a v1.0 SendMessage / SendStreamingMessage whose
// acceptedOutputModes excludes every text-ish range is rejected before a task starts.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

const PORT = 9145;
const BASE = `http://localhost:${PORT}`;
let http: Server;
let store: ReturnType<typeof createPlumbServer>['taskStore'];

beforeAll(() => {
  const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port: PORT, name: 'a2a-content-type-test' });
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

function sendMessageParams(acceptedOutputModes?: unknown) {
  const message = { role: 'user', parts: [{ text: 'hi' }] };
  const configuration: Record<string, unknown> = {};
  if (acceptedOutputModes !== undefined) configuration.acceptedOutputModes = acceptedOutputModes;
  return { message, configuration };
}

describe('SendMessage with acceptedOutputModes that excludes text', () => {
  it('["image/png"] only: -32005 with an ErrorInfo reason CONTENT_TYPE_NOT_SUPPORTED', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendMessage', sendMessageParams(['image/png']), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32005);
    expect(body.error.data).toEqual([
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'CONTENT_TYPE_NOT_SUPPORTED', domain: 'a2a-protocol.org' },
    ]);
    expect(body.error.message).toBe('Incompatible content types: this agent produces text/plain');
    expect(store.list().length).toBe(before); // no task was created
  });

  it('SendStreamingMessage with ["image/png"]: -32005 too', async () => {
    const before = store.list().length;
    const { res, body } = await rpc('SendStreamingMessage', sendMessageParams(['image/png']), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32005);
    expect(store.list().length).toBe(before);
  });
});

describe('SendMessage with acceptedOutputModes that includes a text-ish range', () => {
  const cases: [string, unknown][] = [
    ['["image/png","text/plain"]', ['image/png', 'text/plain']],
    ['["TEXT/PLAIN; charset=utf-8"]', ['TEXT/PLAIN; charset=utf-8']],
    ['["text/*"]', ['text/*']],
    ['["*/*"]', ['*/*']],
    ['[] (empty)', []],
  ];
  for (const [label, modes] of cases) {
    it(`${label}: normal result, no -32005`, async () => {
      const { res, body } = await rpc('SendMessage', sendMessageParams(modes), { 'A2A-Version': '1.0' });
      expect(res.status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result).toBeDefined();
    });
  }

  it('acceptedOutputModes absent entirely: normal result, no -32005', async () => {
    const { res, body } = await rpc('SendMessage', sendMessageParams(), { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
  });
});

describe('a v0.3 request', () => {
  it('message/send with ["image/png"]: answered exactly as on base, no -32005', async () => {
    const params = {
      message: { kind: 'message', role: 'user', parts: [{ kind: 'text', text: 'hi' }] },
      configuration: { acceptedOutputModes: ['image/png'] },
    };
    const { res, body } = await rpc('message/send', params);
    expect(res.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result).toBeDefined();
  });
});
