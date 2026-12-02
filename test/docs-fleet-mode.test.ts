// PLUMB — no doc example may tell a user to write `mode: persistent`.
// No adapter declares that mode; validateFleetConfig rejects it (see fleet-mode.test.ts).

import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const PATTERN = /^\s*mode:\s*persistent\b/;

function trackedMarkdownFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '*.md', 'docs/**/*.md'], { cwd: ROOT }).toString();
  return out.split('\0').filter((f) => f && !f.startsWith('node_modules/'));
}

test('no markdown example sets mode: persistent', () => {
  const hits: string[] = [];
  for (const file of trackedMarkdownFiles()) {
    const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (PATTERN.test(line)) hits.push(`${file}:${i + 1}`);
    });
  }
  expect(hits).toEqual([]);
});
