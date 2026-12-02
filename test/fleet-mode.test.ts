// PLUMB — Fleet mode validation tests
// A declared `mode` that the adapter does not run is a config error, not silent acceptance.

import { describe, it, expect } from 'bun:test';
import { validateFleetConfig } from '../src/config.ts';
import type { FleetConfig } from '../src/config.ts';

function fleetWith(mode?: 'oneshot' | 'persistent'): FleetConfig {
  return {
    version: '1',
    agents: [{ id: 'pi', cli: 'pi', port: 3005, ...(mode ? { mode } : {}) }],
  };
}

describe('validateFleetConfig — mode vs adapter', () => {
  it('rejects a declared mode the adapter does not run', async () => {
    const result = await validateFleetConfig(fleetWith('persistent'));
    const pi = result.agents.find(a => a.id === 'pi')!;
    expect(pi.errors.some(e => e.includes('pi') && e.includes('persistent') && e.includes('oneshot'))).toBe(true);
    expect(result.valid).toBe(false);
  });

  it('accepts a declared mode that matches the adapter', async () => {
    const result = await validateFleetConfig(fleetWith('oneshot'));
    const pi = result.agents.find(a => a.id === 'pi')!;
    expect(pi.errors).toEqual([]);
  });

  it('accepts no declared mode', async () => {
    const result = await validateFleetConfig(fleetWith());
    const pi = result.agents.find(a => a.id === 'pi')!;
    expect(pi.errors).toEqual([]);
  });
});
