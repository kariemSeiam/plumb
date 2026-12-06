// PLUMB — validateFleetConfig must defer "which adapter" to detectAdapter(), not its own matcher.
import { describe, it, expect, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateFleetConfig } from '../src/config.ts';
import type { FleetConfig } from '../src/config.ts';

function fleetWith(cli: string): FleetConfig {
  return {
    version: '1',
    agents: [{ id: 'a', cli, port: 3001 }],
  };
}

describe('validateFleetConfig — matcher parity with detectAdapter', () => {
  it('does not warn "no registered adapter" for a CLI a known adapter matches (cursor-agent)', async () => {
    const result = await validateFleetConfig(fleetWith('cursor-agent --print'));
    const warnings = result.agents[0].warnings;
    expect(warnings.some(w => w.includes('no registered adapter'))).toBe(false);
  });

  it('does not warn "no registered adapter" for a CLI a known adapter matches (aider)', async () => {
    const result = await validateFleetConfig(fleetWith('/usr/local/bin/aider'));
    const warnings = result.agents[0].warnings;
    expect(warnings.some(w => w.includes('no registered adapter'))).toBe(false);
  });

  it('warns exactly once with "no registered adapter" for an unknown CLI', async () => {
    const result = await validateFleetConfig(fleetWith('unknown-tool'));
    const warnings = result.agents[0].warnings;
    const matches = warnings.filter(w => w.includes('no registered adapter'));
    expect(matches.length).toBe(1);
    expect(warnings.length).toBe(1);
  });

  it('warns exactly once with "no registered adapter" for a lookalike CLI (mycat-wrapper)', async () => {
    const result = await validateFleetConfig(fleetWith('mycat-wrapper'));
    const warnings = result.agents[0].warnings;
    const matches = warnings.filter(w => w.includes('no registered adapter'));
    expect(matches.length).toBe(1);
    expect(warnings.length).toBe(1);
  });

  it('produces no warnings for a matched and installed adapter (cat)', async () => {
    const result = await validateFleetConfig(fleetWith('cat'));
    expect(result.agents[0].warnings).toEqual([]);
  });

  it('never sets valid=false for a matched-but-uninstalled adapter', async () => {
    const result = await validateFleetConfig(fleetWith('cursor-agent --print'));
    expect(result.agents[0].errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  describe('install warning', () => {
    const savedPath = process.env.PATH;
    afterEach(() => { process.env.PATH = savedPath; });

    it('warns exactly once that a matched adapter binary is not found when it is off PATH', async () => {
      process.env.PATH = '/usr/bin:/bin';
      const result = await validateFleetConfig(fleetWith('cursor-agent --print'));
      const warnings = result.agents[0].warnings;
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain("'cursor-agent' is not found on this machine");
    });

    it('does not warn when the matched adapter binary is on PATH', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'plumb-fv-'));
      const bin = join(dir, 'cursor-agent');
      writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n');
      chmodSync(bin, 0o755);
      process.env.PATH = `${dir}:/usr/bin:/bin`;
      const result = await validateFleetConfig(fleetWith('cursor-agent --print'));
      expect(result.agents[0].warnings).toEqual([]);
    });
  });
});
