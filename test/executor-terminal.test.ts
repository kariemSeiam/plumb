// PLUMB — terminal status regression (t_f85617d7)
// A completed/failed task must reach a terminal A2A status: the stored Task's
// status.state must leave 'working', and the client-visible message must carry
// taskId so it can be correlated back to the task.

import { describe, it, expect, afterEach } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';

let http: Server | undefined;

afterEach(() => {
  http?.close();
  http = undefined;
});

async function rpc(port: number, message: Record<string, unknown>) {
  const res = await fetch(`http://localhost:${port}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: { message } }),
  });
  return (await res.json()) as any;
}

describe('executor terminal status', () => {
  it('successful run: result message carries taskId and the task store reaches completed', async () => {
    const port = 9856;
    const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port, name: 'terminal-ok' });
    const app = express();
    s.setupApp(app);
    http = app.listen(port);

    const body = await rpc(port, { kind: 'message', messageId: 'term-ok', role: 'user', parts: [{ kind: 'text', text: 'hi' }] });

    expect(body.result.kind).toBe('message');
    expect(body.result.taskId).toBeDefined();
    const stored = s.taskStore.list().find(t => t.id === body.result.taskId);
    expect(stored?.status.state).toBe('completed');
  });

  it('non-zero exit: task reaches failed, not stuck at working', async () => {
    const port = 9857;
    const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'sh -c "exit 1"', port, name: 'terminal-fail' });
    const app = express();
    s.setupApp(app);
    http = app.listen(port);

    await rpc(port, { kind: 'message', messageId: 'term-fail', role: 'user', parts: [{ kind: 'text', text: 'hi' }] });
    await new Promise(r => setTimeout(r, 100));

    const stuck = s.taskStore.list().find(t => t.status.state === 'working');
    expect(stuck).toBeUndefined();
    const failed = s.taskStore.list().find(t => t.status.state === 'failed');
    expect(failed).toBeDefined();
  });

  // succeed() publishes final:false on the status-update, not final:true, because the
  // vendored @a2a-js/sdk's ExecutionEventQueue.events() stops at the FIRST of a
  // 'message' event or a final:true status-update. final:true first would make
  // message/send return a Task (breaking the pinned result.kind === 'message'
  // elsewhere); this test watches the raw SSE stream to pin the only order that
  // keeps both the message-kind result and a terminal task status.
  it('success event order on the wire: status-update(completed, final:false) then message, same taskId', async () => {
    const port = 9860;
    const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port, name: 'terminal-order' });
    const app = express();
    s.setupApp(app);
    http = app.listen(port);

    const res = await fetch(`http://localhost:${port}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'message/stream',
        params: { message: { kind: 'message', messageId: 'term-order', role: 'user', parts: [{ kind: 'text', text: 'hi' }] } },
      }),
    });
    const text = await res.text();
    const events = text.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)).result);

    const statusIdx = events.findIndex(e => e.kind === 'status-update' && e.status.state === 'completed');
    const messageIdx = events.findIndex(e => e.kind === 'message');

    expect(statusIdx).toBeGreaterThanOrEqual(0);
    expect(messageIdx).toBeGreaterThan(statusIdx);
    expect(events[statusIdx].final).toBe(false);
    expect(events[statusIdx].taskId).toBe(events[messageIdx].taskId);
  });
});
