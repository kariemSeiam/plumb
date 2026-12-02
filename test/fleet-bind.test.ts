// PLUMB — fleet up end to end: refuses a bad agent before starting any,
// and the resolved host (not the raw config string) reaches `app.listen`.

import { describe, it, expect } from 'bun:test';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createServer } from 'node:net';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function canConnect(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise(resolve => {
    const sock = createConnection({ host, port, timeout: timeoutMs });
    sock.once('connect', () => { sock.end(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
  });
}

async function waitUntil(cond: () => Promise<boolean>, ms = 5000): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return true;
    if (Date.now() - start > ms) return false;
    await new Promise(r => setTimeout(r, 100));
  }
}

function firstNonInternalIPv4(): string | undefined {
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] ?? []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return undefined;
}

interface Run {
  child: ChildProcessByStdio<null, Readable, Readable>;
  stdout: string;
  stderr: string;
  exit: Promise<number | null>;
}

function runFleetUp(configPath: string, registryDir: string): Run {
  const child = spawn('bun', ['run', 'src/main.ts', 'fleet', 'up', '-c', configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PLUMB_REGISTRY_DIR: registryDir },
  });
  const run: Run = {
    child,
    stdout: '',
    stderr: '',
    exit: new Promise(resolve => child.once('exit', code => resolve(code))),
  };
  child.stdout.on('data', d => { run.stdout += String(d); });
  child.stderr.on('data', d => { run.stderr += String(d); });
  return run;
}

describe('fleet up — bind refusal and host plumbing (end to end)', () => {
  it('refuses the whole fleet before any agent is spawned or registered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plumb-fleet-bind-'));
    const registryDir = join(dir, 'registry');
    const port1 = await freePort();
    const port2 = await freePort();
    const configPath = join(dir, 'plumb.yaml');
    writeFileSync(configPath, [
      'version: "1"',
      'agents:',
      '  - id: good',
      '    cli: cat',
      `    port: ${port1}`,
      '    host: 127.0.0.1',
      '  - id: bad',
      '    cli: cat',
      `    port: ${port2}`,
      '    host: 0.0.0.0',
      '',
    ].join('\n'));

    const run = runFleetUp(configPath, registryDir);
    const code = await run.exit;

    expect(code).toBe(1);
    expect(run.stderr).toContain('Refusing to bind');
    expect(await canConnect('127.0.0.1', port1)).toBe(false);
    const files = existsSync(registryDir) ? readdirSync(registryDir).filter(f => f.endsWith('.json')) : [];
    expect(files).toEqual([]);

    rmSync(dir, { recursive: true, force: true });
  });

  it('binds a host-less agent to loopback only — a non-loopback address on the same port refuses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plumb-fleet-bind-'));
    const registryDir = join(dir, 'registry');
    const port = await freePort();
    const configPath = join(dir, 'plumb.yaml');
    writeFileSync(configPath, [
      'version: "1"',
      'agents:',
      '  - id: loopback-only',
      '    cli: cat',
      `    port: ${port}`,
      '',
    ].join('\n'));

    const run = runFleetUp(configPath, registryDir);
    try {
      const up = await waitUntil(() => canConnect('127.0.0.1', port));
      expect(up).toBe(true);

      const external = firstNonInternalIPv4();
      if (!external) {
        console.log('skip: machine has no non-internal IPv4 address to probe');
      } else {
        expect(await canConnect(external, port)).toBe(false);
      }
    } finally {
      run.child.kill('SIGTERM');
      await run.exit;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts a non-loopback agent that has an apiKey', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plumb-fleet-bind-'));
    const registryDir = join(dir, 'registry');
    const port = await freePort();
    const configPath = join(dir, 'plumb.yaml');
    writeFileSync(configPath, [
      'version: "1"',
      'agents:',
      '  - id: keyed',
      '    cli: cat',
      `    port: ${port}`,
      '    host: 0.0.0.0',
      '    apiKey: test-key-123',
      '',
    ].join('\n'));

    const run = runFleetUp(configPath, registryDir);
    try {
      const up = await waitUntil(() => canConnect('127.0.0.1', port));
      expect(up).toBe(true);
      expect(run.stderr).not.toContain('Refusing to bind');
    } finally {
      run.child.kill('SIGTERM');
      await run.exit;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
