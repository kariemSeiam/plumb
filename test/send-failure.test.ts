// PLUMB — `plumb send` must print the agent's error, not the raw envelope (t_0a0e07c0)
// When the wrapped agent exits non-zero, message/send returns a task whose text
// sits in result.status.message.parts (the fail() shape), not result.parts or
// result.status.artifacts. extractSendOutput must read that, and `send` must
// print it on stderr with a non-zero exit.

import { describe, it, expect, afterEach } from 'bun:test';
import { spawn } from 'node:child_process';
import express from 'express';
import type { Server } from 'node:http';
import { createPlumbServer } from '../src/core/server.ts';
import { EchoAdapter } from '../src/adapters/echo.ts';
import { extractSendOutput } from '../src/core/send-output.ts';

describe('extractSendOutput', () => {
  it('reads the fail() shape: task result, failed state, status.message.parts', () => {
    const result = {
      kind: 'task',
      id: 't1',
      status: {
        state: 'failed',
        message: {
          kind: 'message',
          role: 'agent',
          parts: [{ kind: 'text', text: 'Process exited with code 3' }],
        },
      },
    };
    expect(extractSendOutput(result)).toEqual({ text: 'Process exited with code 3', isFailure: true, matched: true });
  });

  it('reads the rejected state the same way as failed', () => {
    const result = {
      kind: 'task',
      status: {
        state: 'rejected',
        message: { parts: [{ kind: 'text', text: 'No message text provided.' }] },
      },
    };
    expect(extractSendOutput(result)).toEqual({ text: 'No message text provided.', isFailure: true, matched: true });
  });

  it('reads the canceled state the same way as failed (cancelTask\'s final status-update)', () => {
    const result = {
      kind: 'task',
      status: {
        state: 'canceled',
        message: { parts: [{ kind: 'text', text: 'Task cancelled.' }] },
      },
    };
    expect(extractSendOutput(result)).toEqual({ text: 'Task cancelled.', isFailure: true, matched: true });
  });

  it('reads the message-kind success shape unchanged', () => {
    const result = { kind: 'message', parts: [{ kind: 'text', text: 'Hello' }] };
    expect(extractSendOutput(result)).toEqual({ text: 'Hello', isFailure: false, matched: true });
  });

  it('marks a message-kind result with an empty text part as matched, not a raw envelope', () => {
    const result = { kind: 'message', parts: [{ kind: 'text', text: '' }] };
    expect(extractSendOutput(result)).toEqual({ text: '', isFailure: false, matched: true });
  });

  it('marks a message-kind result with only a file part as unmatched, not a blank line', () => {
    const result = { kind: 'message', parts: [{ kind: 'file', file: { uri: 'https://example.test/out.png' } }] };
    expect(extractSendOutput(result)).toEqual({ text: '', isFailure: false, matched: false });
  });

  it('marks a message-kind result with only a data part as unmatched, not a blank line', () => {
    const result = { kind: 'message', parts: [{ kind: 'data', data: { answer: 42 } }] };
    expect(extractSendOutput(result)).toEqual({ text: '', isFailure: false, matched: false });
  });

  it('reads the task-kind artifacts shape unchanged', () => {
    const result = {
      kind: 'task',
      status: { state: 'completed', artifacts: [{ parts: [{ text: 'artifact output' }] }] },
    };
    expect(extractSendOutput(result)).toEqual({ text: 'artifact output', isFailure: false, matched: true });
  });

  it('returns empty, non-failure, unmatched for an undefined result', () => {
    expect(extractSendOutput(undefined)).toEqual({ text: '', isFailure: false, matched: false });
  });
});

// The server under test runs in this same process. spawnSync would block
// this thread's event loop while the child's HTTP request waits on it —
// a self-deadlock. Use async spawn so the server can answer the request.
function runSend(port: number, message: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('bun', ['run', 'src/main.ts', 'send', 'x', message, '--port', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stdout, stderr }); }, 10_000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe('plumb send against a failing agent (end-to-end)', () => {
  let http: Server | undefined;

  afterEach(() => {
    http?.close();
    http = undefined;
  });

  it('prints "Process exited with code 3" on stderr and exits non-zero', async () => {
    const port = 9858;
    const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'sh -c "exit 3"', port, name: 'send-fail' });
    const app = express();
    s.setupApp(app);
    http = app.listen(port);
    await new Promise(r => setTimeout(r, 50));

    const { code, stdout, stderr } = await runSend(port, 'hi');

    expect(code).not.toBe(0);
    expect(stderr).toContain('Process exited with code 3');
    expect(stdout).not.toContain('Process exited with code 3');
  }, 15_000);

  it('still prints success text on stdout with exit 0', async () => {
    const port = 9859;
    const s = createPlumbServer({ adapter: new EchoAdapter(), cli: 'cat', port, name: 'send-ok' });
    const app = express();
    s.setupApp(app);
    http = app.listen(port);
    await new Promise(r => setTimeout(r, 50));

    const { code, stdout } = await runSend(port, 'hello there');

    expect(code).toBe(0);
    expect(stdout).toContain('hello there');
  }, 15_000);
});

// A plain JSON-RPC stub standing in for a non-plumb A2A peer: `plumb send --url`
// can hit any server that speaks the protocol, and extractSendOutput/cli.ts
// must cope with shapes a Plumb server itself never produces (file/data-only
// message, a task already in a terminal 'canceled' state).
function mockA2AServer(port: number, result: Record<string, unknown>): Server {
  const app = express();
  app.use(express.json());
  app.post('/a2a/jsonrpc', (_req, res) => {
    res.json({ jsonrpc: '2.0', result });
  });
  return app.listen(port);
}

describe('plumb send against an arbitrary A2A peer (end-to-end)', () => {
  let http: Server | undefined;

  afterEach(() => {
    http?.close();
    http = undefined;
  });

  it('prints exactly one blank line on stdout with exit 0 for an empty text reply', async () => {
    const port = 9861;
    http = mockA2AServer(port, { kind: 'message', parts: [{ kind: 'text', text: '' }] });

    const { code, stdout } = await runSend(port, 'hi');

    expect(code).toBe(0);
    expect(stdout).toBe('\n');
  }, 15_000);

  it('prints "Task cancelled." on stderr and exits non-zero for a canceled task', async () => {
    const port = 9862;
    http = mockA2AServer(port, {
      kind: 'task',
      id: 't1',
      status: {
        state: 'canceled',
        message: { kind: 'message', role: 'agent', parts: [{ kind: 'text', text: 'Task cancelled.' }] },
      },
    });

    const { code, stdout, stderr } = await runSend(port, 'hi');

    expect(code).not.toBe(0);
    expect(stderr).toContain('Task cancelled.');
    expect(stdout).not.toContain('Task cancelled.');
  }, 15_000);

  it('prints the raw envelope for a reply made only of file/data parts', async () => {
    const port = 9863;
    const result = { kind: 'message', parts: [{ kind: 'file', file: { uri: 'https://example.test/out.png' } }] };
    http = mockA2AServer(port, result);

    const { code, stdout } = await runSend(port, 'hi');

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ jsonrpc: '2.0', result });
  }, 15_000);
});
