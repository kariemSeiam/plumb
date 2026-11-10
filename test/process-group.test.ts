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
    }
  });
});
