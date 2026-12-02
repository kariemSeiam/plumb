// PLUMB — INK Metadata Conformance Tests
// Verifies INK metadata extraction, enforcement, and ledger propagation.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync, readFileSync } from 'node:fs';
import { RequestContext, ServerCallContext, type ExecutionEventBus } from '@a2a-js/sdk/server';
import { PlumbExecutor } from '../src/core/executor.ts';
import { Ledger } from '../src/core/ledger.ts';
import { GenericAdapter } from '../src/adapters/generic.ts';
import type { PlumbConfig } from '../src/types.ts';

const PORT = 9110;
const BASE_URL = `http://localhost:${PORT}`;
const LEDGER_DIR = '.plumb/ledger';
let server: ChildProcess;

function waitForServer(url: string, timeout = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = async () => {
      try {
        const res = await fetch(url);
        if (res.ok) return resolve();
      } catch {}
      if (Date.now() - start > timeout) return reject(new Error('Server timeout'));
      setTimeout(check, 100);
    };
    check();
  });
}

function sendTask(metadata: Record<string, unknown>, text = 'hello plumb'): Promise<Response> {
  return fetch(`${BASE_URL}/a2a/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'message/send',
      params: {
        message: {
          messageId: `test-${Date.now()}`,
          role: 'user',
          parts: [{ kind: 'text', text }],
          metadata,
        },
      },
      id: `req-${Date.now()}`,
    }),
  });
}

/** Read ledger entries filtered by optional correlationId. */
function readLedger(correlationId?: string): Record<string, unknown>[] {
  const today = new Date().toISOString().slice(0, 10);
  const ledgerPath = `${LEDGER_DIR}/${today}.jsonl`;
  if (!existsSync(ledgerPath)) return [];
  const lines = readFileSync(ledgerPath, 'utf-8').trim().split('\n').filter(Boolean);
  return lines.map(l => JSON.parse(l)).filter(e =>
    !correlationId || (e.ink as Record<string, unknown> | undefined)?.correlationId === correlationId
  );
}

describe('INK Metadata', () => {
  beforeAll(async () => {
    if (existsSync(LEDGER_DIR)) rmSync(LEDGER_DIR, { recursive: true });

    server = spawn('bun', ['run', 'src/main.ts', 'wrap', 'cat', '--port', String(PORT)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    await waitForServer(`${BASE_URL}/health`);
  }, 20_000);

  afterAll(() => {
    if (server) server.kill('SIGTERM');
  });

  it('propagates correlationId to ledger', async () => {
    const correlationId = 'corr-test-001';
    const res = await sendTask({ correlationId });
    expect(res.ok).toBe(true);

    await new Promise(r => setTimeout(r, 300));
    const entries = readLedger(correlationId);
    expect(entries.length).toBeGreaterThan(0);

    const submitted = entries.find(e => e.type === 'task_submitted') as Record<string, unknown>;
    expect(submitted).toBeDefined();
    const ink = submitted.ink as Record<string, unknown>;
    expect(ink.correlationId).toBe(correlationId);
    // senderUnixMs should be auto-stamped with arrival time
    expect(typeof ink.senderUnixMs).toBe('number');
    expect(ink.senderUnixMs as number).toBeGreaterThan(0);
  });

  it('enforces deadlineUnixMs — rejects expired deadline at admission', async () => {
    const deadlineUnixMs = Date.now() - 1000; // 1 second ago — expired
    const res = await sendTask({ deadlineUnixMs });
    expect(res.ok).toBe(true);
    const data = await res.json() as { error?: { message?: string } };
    // Task was rejected before spawning — SDK wraps as internal error
    expect(data.error).toBeDefined();
  });

  it('enforces depth — rejects depth >= maxDepth (4)', async () => {
    const res = await sendTask({ depth: 4 });
    expect(res.ok).toBe(true);
    const data = await res.json() as { error?: { message?: string } };
    expect(data.error).toBeDefined();
  });

  it('rejects inter-Plumb traffic without senderUnixMs (depth > 0)', async () => {
    const res = await sendTask({ depth: 2 }); // no senderUnixMs
    expect(res.ok).toBe(true);
    const data = await res.json() as { error?: { message?: string } };
    expect(data.error).toBeDefined();
  });

  it('accepts depth 0 without senderUnixMs (top-of-mesh)', async () => {
    const correlationId = 'corr-depth0-no-sender';
    const res = await sendTask({ depth: 0, correlationId }); // no senderUnixMs, fine at depth 0
    expect(res.ok).toBe(true);

    await new Promise(r => setTimeout(r, 300));
    const entries = readLedger(correlationId);
    const submitted = entries.find(e => e.type === 'task_submitted') as Record<string, unknown> | undefined;
    expect(submitted).toBeDefined();
    const ink = submitted!.ink as Record<string, unknown>;
    expect(ink.depth).toBe(1); // incremented from 0 to 1
  });

  it('rejects negative depth', async () => {
    const res = await sendTask({ depth: -1 });
    expect(res.ok).toBe(true);
    const data = await res.json() as { error?: { message?: string } };
    expect(data.error).toBeDefined();
  });

  it('allows depth 0-3 and increments', async () => {
    const correlationId = 'corr-depth-inc-v3';
    const res = await sendTask({ depth: 2, correlationId, senderUnixMs: Date.now() });
    expect(res.ok).toBe(true);

    await new Promise(r => setTimeout(r, 300));
    const entries = readLedger(correlationId);
    const submitted = entries.find(e => e.type === 'task_submitted') as Record<string, unknown> | undefined;
    expect(submitted).toBeDefined();
    const ink = submitted!.ink as Record<string, unknown>;
    // Depth should be incremented from 2 to 3
    expect(ink.depth).toBe(3);
  });

  it('enforces budgetMs — subtracts real elapsed time', async () => {
    // Set budget so tight that real elapsed (>1ms) exhausts it
    const senderUnixMs = Date.now() - 10; // pretend the sender started 10ms ago
    const budgetMs = 200; // generous budget that should still leave room
    
    // Test with a budget already mostly consumed by elapsed time
    const res = await sendTask({ budgetMs: 5, senderUnixMs: Date.now() - 100 });
    expect(res.ok).toBe(true);
    const data = await res.json() as { error?: { message?: string } };
    expect(data.error).toBeDefined();
  });

  it('propagates priority, traceparent, tracestate through ledger', async () => {
    const correlationId = 'corr-w3c-v2';
    const metadata = {
      correlationId,
      priority: 'critical',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'rojo=00f067aa0ba902b7',
    };
    const res = await sendTask(metadata);
    expect(res.ok).toBe(true);

    await new Promise(r => setTimeout(r, 300));
    const entries = readLedger(correlationId);
    const submitted = entries.find(e => e.type === 'task_submitted') as Record<string, unknown> | undefined;
    expect(submitted).toBeDefined();
    const ink = submitted!.ink as Record<string, unknown>;
    expect(ink.priority).toBe('critical');
    expect(ink.traceparent).toBe(metadata.traceparent);
    expect(ink.tracestate).toBe(metadata.tracestate);
  });

  it('strips malformed traceparent instead of rejecting', async () => {
    const res = await sendTask({ traceparent: 'not-a-valid-traceparent' }, 'malformed tp');
    expect(res.ok).toBe(true);

    // Task should succeed normally since malformed traceparent is stripped, not rejected
    const data = await res.json() as { result?: { parts?: Array<{ text?: string }> } };
    expect(data.result).toBeDefined();
  });

  it('omits ink from ledger when no metadata provided', async () => {
    const res = await sendTask({}, 'plain text no metadata');
    expect(res.ok).toBe(true);

    await new Promise(r => setTimeout(r, 300));
    const allEntries = readLedger();
    const submittedEntries = allEntries.filter(e => e.type === 'task_submitted');
    // At least one submitted entry should exist without ink
    const noInkEntries = submittedEntries.filter(e => !e.ink || Object.keys(e.ink as Record<string, unknown>).length === 0);
    expect(noInkEntries.length).toBeGreaterThan(0);
  });

  it('dedupes a duplicate idempotencyKey into a single task_submitted entry', async () => {
    const idempotencyKey = `idem-dup-${Date.now()}`;
    const res1 = await sendTask({ idempotencyKey });
    expect(res1.ok).toBe(true);
    const res2 = await sendTask({ idempotencyKey });
    expect(res2.ok).toBe(true);

    await new Promise(r => setTimeout(r, 300));
    const submitted = readLedger().filter(e =>
      e.type === 'task_submitted' && (e.ink as Record<string, unknown> | undefined)?.idempotencyKey === idempotencyKey
    );
    expect(submitted.length).toBe(1);
  });

  it('replays the original taskId and result for a duplicate idempotencyKey', async () => {
    const idempotencyKey = `idem-replay-${Date.now()}`;
    const res1 = await sendTask({ idempotencyKey }, 'first send');
    expect(res1.ok).toBe(true);
    await new Promise(r => setTimeout(r, 300));

    const submitted = readLedger().find(e =>
      e.type === 'task_submitted' && (e.ink as Record<string, unknown> | undefined)?.idempotencyKey === idempotencyKey
    ) as Record<string, unknown> | undefined;
    expect(submitted).toBeDefined();
    const originalTaskId = submitted!.taskId as string;

    const res2 = await sendTask({ idempotencyKey }, 'first send');
    expect(res2.ok).toBe(true);
    const data2 = await res2.json() as {
      result?: { id?: string; status?: { state?: string; message?: { parts?: Array<{ text?: string }> } } };
    };
    expect(data2.result?.id).toBe(originalTaskId);
    expect(data2.result?.status?.state).toBe('completed');
    expect(data2.result?.status?.message?.parts?.[0]?.text).toBe('first send\n');

    // The replay must not have spawned a second run.
    await new Promise(r => setTimeout(r, 300));
    const submittedAfter = readLedger().filter(e =>
      e.type === 'task_submitted' && (e.ink as Record<string, unknown> | undefined)?.idempotencyKey === idempotencyKey
    );
    expect(submittedAfter.length).toBe(1);
  });

  it('does not dedupe distinct idempotencyKeys', async () => {
    const keyA = `idem-distinct-a-${Date.now()}`;
    const keyB = `idem-distinct-b-${Date.now()}`;
    await sendTask({ idempotencyKey: keyA });
    await sendTask({ idempotencyKey: keyB });

    await new Promise(r => setTimeout(r, 300));
    const entries = readLedger().filter(e => e.type === 'task_submitted');
    const subA = entries.filter(e => (e.ink as Record<string, unknown> | undefined)?.idempotencyKey === keyA);
    const subB = entries.filter(e => (e.ink as Record<string, unknown> | undefined)?.idempotencyKey === keyB);
    expect(subA.length).toBe(1);
    expect(subB.length).toBe(1);
  });
});

// ─── Idempotency dedup — unit level ──────────────────────────────────────────
// Drives PlumbExecutor directly (no HTTP, no subprocess) so TTL and settle
// timing can be controlled precisely instead of waiting out the real default.

function fakeBus(): { bus: ExecutionEventBus; events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const bus = {
    publish(event: Record<string, unknown>) { events.push(event); },
    on() { return bus; },
    off() { return bus; },
    once() { return bus; },
    removeAllListeners() { return bus; },
    finished() {},
  } as unknown as ExecutionEventBus;
  return { bus, events };
}

function fakeCtx(opts: { taskId: string; contextId: string; idempotencyKey: string; userName?: string }): RequestContext {
  const userMessage = {
    kind: 'message' as const,
    messageId: `msg-${opts.taskId}`,
    role: 'user' as const,
    parts: [{ kind: 'text' as const, text: 'hi' }],
    metadata: { idempotencyKey: opts.idempotencyKey },
  };
  const context = opts.userName !== undefined
    ? new ServerCallContext(undefined, { isAuthenticated: true, userName: opts.userName })
    : undefined;
  return new RequestContext(userMessage, opts.taskId, opts.contextId, undefined, undefined, context);
}

function makeExecutor(cli: string, idempotencyTtlMs: number): PlumbExecutor {
  const config: PlumbConfig = { cli, port: 0, taskTimeout: 300, idempotencyTtlMs };
  return new PlumbExecutor(new GenericAdapter(cli), config, new Ledger());
}

function idempotencySubmits(idempotencyKey: string): Record<string, unknown>[] {
  return readLedger().filter(e =>
    e.type === 'task_submitted' && (e.ink as Record<string, unknown> | undefined)?.idempotencyKey === idempotencyKey
  );
}

describe('Idempotency dedup (unit)', () => {
  it('keeps an in-flight idempotencyKey entry alive past its TTL (no eviction before settle)', async () => {
    const idempotencyKey = `idem-inflight-${Date.now()}`;
    const executor = makeExecutor("sh -c 'sleep 0.4; cat'", 50); // TTL far shorter than the task's runtime
    const taskId1 = `t1-${idempotencyKey}`;

    const done1 = executor.execute(fakeCtx({ taskId: taskId1, contextId: 'c1', idempotencyKey }), fakeBus().bus);

    await new Promise(r => setTimeout(r, 250)); // TTL (50ms) long expired; task is still mid-sleep

    const { bus: bus2, events: events2 } = fakeBus();
    await executor.execute(fakeCtx({ taskId: `t2-${idempotencyKey}`, contextId: 'c2', idempotencyKey }), bus2);
    const taskEvent = events2.find(e => e.kind === 'task') as { id?: string } | undefined;
    expect(taskEvent?.id).toBe(taskId1); // replayed the still-running original, not a new run

    await done1;
    await executor.shutdown();

    expect(idempotencySubmits(idempotencyKey).length).toBe(1);
  }, 10_000);

  it('counts the idempotencyKey replay window from settle, not submit, and still expires it', async () => {
    const idempotencyKey = `idem-settle-${Date.now()}`;
    const executor = makeExecutor("sh -c 'sleep 0.3; cat'", 120); // TTL shorter than the run, longer than nothing
    const taskId1 = `t1-${idempotencyKey}`;

    await executor.execute(fakeCtx({ taskId: taskId1, contextId: 'c1', idempotencyKey }), fakeBus().bus);
    // Settled ~300ms after submit — a submit-anchored 120ms TTL would already be
    // long expired here. A settle-anchored window has just opened.

    const { bus: bus2, events: events2 } = fakeBus();
    await executor.execute(fakeCtx({ taskId: `t2-${idempotencyKey}`, contextId: 'c2', idempotencyKey }), bus2);
    const replay = events2.find(e => e.kind === 'status-update') as { status?: { state?: string } } | undefined;
    expect(replay?.status?.state).toBe('completed'); // replayed, not re-run

    await new Promise(r => setTimeout(r, 250)); // past settle + 120ms TTL

    const taskId3 = `t3-${idempotencyKey}`;
    await executor.execute(fakeCtx({ taskId: taskId3, contextId: 'c3', idempotencyKey }), fakeBus().bus);
    await executor.shutdown();

    expect(idempotencySubmits(idempotencyKey).map(e => e.taskId)).toEqual([taskId1, taskId3]);
  }, 10_000);

  it('scopes a duplicate idempotencyKey by callerIdentity — different callers never share a slot', async () => {
    const idempotencyKey = `idem-identity-${Date.now()}`;
    const executor = makeExecutor('cat', 60_000);

    const taskIdA = `tA-${idempotencyKey}`;
    await executor.execute(fakeCtx({ taskId: taskIdA, contextId: 'cA', idempotencyKey, userName: 'identityA' }), fakeBus().bus);

    const taskIdB = `tB-${idempotencyKey}`;
    await executor.execute(fakeCtx({ taskId: taskIdB, contextId: 'cB', idempotencyKey, userName: 'identityB' }), fakeBus().bus);

    // Same key, different identity — both ran as fresh tasks, neither deduped against the other.
    expect(idempotencySubmits(idempotencyKey).map(e => e.taskId).sort()).toEqual([taskIdA, taskIdB].sort());

    const { bus: busA2, events: eventsA2 } = fakeBus();
    await executor.execute(fakeCtx({ taskId: `tA2-${idempotencyKey}`, contextId: 'cA2', idempotencyKey, userName: 'identityA' }), busA2);
    const replayA = eventsA2.find(e => e.kind === 'status-update') as { taskId?: string } | undefined;
    expect(replayA?.taskId).toBe(taskIdA); // identityA's duplicate only ever sees identityA's taskId

    await executor.shutdown();
  });
});
