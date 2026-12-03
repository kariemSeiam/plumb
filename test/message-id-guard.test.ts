// PLUMB — messageIdMiddleware must not crash or overwrite on non-object/empty message.
// Regression for a 500 HTML leak when `params.message` is a primitive, and for an
// explicit `messageId: ""` being silently replaced instead of rejected.
//
// Every expected value below was verified against this branch's pre-fix commit (base)
// with a live curl matrix, not assumed: message/send and message/stream (the native
// v0.3 names) see the raw, untransformed `params.message` and answer -32602 for
// string/number/boolean/array, and -32603 for null (an unrelated, pre-existing SDK gap
// where `incomingMessage.messageId` is read without a null check — present on base too).
// SendMessage and SendStreamingMessage (v1 proto names) only dispatch at all behind the
// A2A-Version: 1.0 header; without it they're an unrecognized method (-32601) on base and
// after this fix alike, independent of the message shape.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

const PORT = 9143;
const BASE = `http://localhost:${PORT}`;
let http: Server;

beforeAll(() => {
  const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port: PORT, name: 'message-id-guard-test' });
  const app = express();
  s.setupApp(app);
  http = app.listen(PORT);
});

afterAll(() => {
  http?.close();
});

async function rawPost(method: string, params: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  return { res, text };
}

/** Pull the JSON-RPC error out of either a plain JSON body or an SSE `event: error` frame. */
function errorOf(text: string): { code: number; message: string } | undefined {
  const sse = text.match(/^data: (.*)$/m) ?? text.match(/^event: error\ndata: (.*)$/m);
  const raw = sse ? sse[1] : text;
  try { return JSON.parse(raw).error; } catch { return undefined; }
}

const BAD_MESSAGES: Array<[string, unknown]> = [
  ['string', 'abc'],
  ['number', 5],
  ['boolean', true],
  ['array', ['x']],
];

for (const method of ['message/send', 'message/stream']) {
  describe(`${method} with a non-object message`, () => {
    for (const [label, message] of BAD_MESSAGES) {
      it(`${label} answers HTTP 200 with error.code -32602, not a 500`, async () => {
        const { res, text } = await rawPost(method, { message });
        expect(res.status).toBe(200);
        expect(errorOf(text)?.code).toBe(-32602);
      });
    }

    it('null answers HTTP 200 with -32602 (was -32603 on base)', async () => {
      const { res, text } = await rawPost(method, { message: null });
      expect(res.status).toBe(200);
      expect(errorOf(text)?.code).toBe(-32602);
    });
  });
}

for (const method of ['SendMessage', 'SendStreamingMessage']) {
  describe(`${method} with a non-object message, no A2A-Version header`, () => {
    for (const [label, message] of [...BAD_MESSAGES, ['null', null] as [string, unknown]]) {
      it(`${label} answers HTTP 200, not a 500`, async () => {
        const { res, text } = await rawPost(method, { message });
        expect(res.status).toBe(200);
        expect(errorOf(text)?.code).toBe(-32601); // unrecognized without the v1.0 header
      });
    }
  });
}

for (const method of ['SendMessage', 'SendStreamingMessage']) {
  describe(`${method} with A2A-Version 1.0 and a non-object message`, () => {
    for (const [label, message] of [...BAD_MESSAGES, ['null', null] as [string, unknown]]) {
      it(`${label} answers HTTP 200 with -32602 and starts no task`, async () => {
        const { res, text } = await rawPost(method, { message }, { 'A2A-Version': '1.0' });
        expect(res.status).toBe(200);
        expect(errorOf(text)?.code).toBe(-32602);
        expect(text).not.toContain('statusUpdate');
      });
    }
  });
}

describe('send with an empty-string messageId', () => {
  it('is rejected with -32602, not silently replaced', async () => {
    const { res, text } = await rawPost('SendMessage', {
      message: { messageId: '', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
    }, { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(errorOf(text)?.code).toBe(-32602);
  });
});

describe('send with an object message and no messageId', () => {
  it('still gets a generated id', async () => {
    const { res, text } = await rawPost('SendMessage', {
      message: { role: 'ROLE_USER', parts: [{ text: 'hi' }] },
    }, { 'A2A-Version': '1.0' });
    expect(res.status).toBe(200);
    expect(errorOf(text)).toBeUndefined();
    expect(JSON.parse(text).result).toBeDefined();
  });
});

describe('oversize body on /a2a/jsonrpc', () => {
  it('stays 413 with a small maxRequestBytes', async () => {
    const port = PORT + 1;
    const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port, name: 'oversize-test', maxRequestBytes: 64 });
    const app = express();
    s.setupApp(app);
    const server = app.listen(port);
    try {
      const res = await fetch(`http://localhost:${port}/a2a/jsonrpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'x'.repeat(500) }] } } }),
      });
      expect(res.status).toBe(413);
    } finally {
      server.close();
    }
  });
});

describe('malformed body on /a2a/rest/v1/message:send', () => {
  it('stays 400 and is not a JSON-RPC body', async () => {
    const res = await fetch(`${BASE}/a2a/rest/v1/message:send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    const text = await res.text();
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).not.toContain('application/json');
    expect(text).not.toContain('"jsonrpc"');
  });
});
