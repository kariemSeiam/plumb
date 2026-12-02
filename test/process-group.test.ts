// PLUMB — Process Group Kill Test
// Proves ProcessManager.kill reaps the whole process group, not just the direct child.
// A grandchild (tool subprocess spawned by the wrapped agent) must not outlive cancel.

import { describe, test, expect } from 'bun:test';
import { execSync } from 'node:child_process';
import { ProcessManager } from '../src/core/process.ts';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleepGrandchildPids(parentPid: number): number[] {
  let out = '';
  try {
    out = execSync('ps -o pid=,ppid= -C sleep').toString();
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const line of out.trim().split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 2) continue;
    const [pidStr, ppidStr] = parts;
    if (Number(ppidStr) === parentPid) pids.push(Number(pidStr));
  }
  return pids;
}

describe('ProcessManager process-group kill', () => {
  test('kill reaps grandchild processes spawned by the wrapped agent', async () => {
    const pm = new ProcessManager();
    let grandchildPids: number[] = [];
    let pid: number | undefined;

    try {
      const proc = pm.spawn(
        'group-kill-task',
        'bash',
        ['-c', 'sleep 122 & sleep 122 & wait'],
        {},
        {
          onLine: () => {},
          onError: () => {},
          onExit: () => {},
        },
      );
      pid = proc.pid;

      await new Promise((resolve) => setTimeout(resolve, 400));
      grandchildPids = sleepGrandchildPids(proc.pid!);
      expect(grandchildPids.length).toBe(2);
      expect(grandchildPids.every(isAlive)).toBe(true);

      pm.kill('group-kill-task');
      await new Promise((resolve) => setTimeout(resolve, 1200));

      for (const pid of grandchildPids) {
        expect(isAlive(pid)).toBe(false);
      }
    } finally {
      for (const pid of grandchildPids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
      // Belt-and-suspenders: a failed grandchild discovery above must not leak sleeps.
      if (pid) { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  });

  test('SIGTERM-resistant descendant does not outlive the group SIGKILL escalation', async () => {
    const pm = new ProcessManager();

    const proc = pm.spawn(
      'sigterm-resistant-task',
      'bash',
      ['-c', 'sh -c "trap \'\' TERM; while true; do sleep 1; done" & wait'],
      {},
      {
        onLine: () => {},
        onError: () => {},
        onExit: () => {},
      },
    );
    const pid = proc.pid!;

    try {
      // Give the inner shell time to install its TERM trap before signaling.
      await new Promise((resolve) => setTimeout(resolve, 400));

      pm.kill('sigterm-resistant-task', 300);
      await new Promise((resolve) => setTimeout(resolve, 2000));

      let groupAlive = true;
      try {
        process.kill(-pid, 0);
      } catch {
        groupAlive = false;
      }
      expect(groupAlive).toBe(false);
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  test('killAll clean-exit resolves promptly with the group gone, every run', async () => {
    for (let i = 0; i < 10; i++) {
      const pm = new ProcessManager();
      const proc = pm.spawn(
        `killall-clean-${i}`,
        'bash',
        ['-c', 'sleep 122 & sleep 122 & wait'],
        {},
        {
          onLine: () => {},
          onError: () => {},
          onExit: () => {},
        },
      );
      const pid = proc.pid!;

      try {
        await new Promise((resolve) => setTimeout(resolve, 400));

        const start = Date.now();
        await pm.killAll();
        const elapsed = Date.now() - start;

        expect(elapsed).toBeLessThan(1500);
        let groupAlive = true;
        try {
          process.kill(-pid, 0);
        } catch {
          groupAlive = false;
        }
        expect(groupAlive).toBe(false);
      } finally {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  }, 30000);
});
