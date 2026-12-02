import { describe, it, expect } from 'bun:test';
import { ProcessManager } from '../src/core/process.ts';

describe('ProcessManager stdin', () => {
  it('survives an agent that exits before reading its prompt (EPIPE)', async () => {
    const pm = new ProcessManager();
    for (let i = 0; i < 20; i++) {
      const id = `epipe-${i}`;
      const exited = new Promise<number | null>((resolve) => {
        pm.spawn(id, 'sh', ['-c', 'exit 3'], {}, {
          onLine: () => {}, onError: () => {}, onExit: (code) => resolve(code),
        });
      });
      // Written while the child is dying: a big payload and no reader.
      pm.stdin(id, 'x'.repeat(1 << 20), true);
      expect(await exited).toBe(3);
    }
    await new Promise(r => setTimeout(r, 200));
  });
});
