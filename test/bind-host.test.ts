// PLUMB — bind-host resolver
// Shared by `plumb wrap` and `plumb fleet up`: default loopback, refuse a
// non-loopback host unless a key is set.

import { describe, it, expect } from 'bun:test';
import { resolveBindHost } from '../src/core/bind.ts';

describe('resolveBindHost', () => {
  it('defaults to 127.0.0.1 when no host given', () => {
    const r = resolveBindHost(undefined, false);
    expect(r.host).toBe('127.0.0.1');
    expect(r.refused).toBe(false);
  });

  it('refuses 0.0.0.0 without a key', () => {
    const r = resolveBindHost('0.0.0.0', false);
    expect(r.refused).toBe(true);
  });

  it('refuses :: without a key', () => {
    const r = resolveBindHost('::', false);
    expect(r.refused).toBe(true);
  });

  it('allows 0.0.0.0 with a key', () => {
    const r = resolveBindHost('0.0.0.0', true);
    expect(r.refused).toBe(false);
    expect(r.host).toBe('0.0.0.0');
  });

  it('allows :: with a key', () => {
    const r = resolveBindHost('::', true);
    expect(r.refused).toBe(false);
  });

  it('accepts localhost without a key', () => {
    const r = resolveBindHost('localhost', false);
    expect(r.refused).toBe(false);
  });

  it('accepts ::1 without a key', () => {
    const r = resolveBindHost('::1', false);
    expect(r.refused).toBe(false);
  });

  it('accepts 127.0.0.1 without a key', () => {
    const r = resolveBindHost('127.0.0.1', false);
    expect(r.refused).toBe(false);
  });
});
