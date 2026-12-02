// PLUMB — Push notification SSRF guard
// The A2A SDK's DefaultPushNotificationSender fetches a caller-supplied
// pushNotificationConfig.url with no restriction and follows redirects.
// This guard refuses non-https (unless PLUMB_PUSH_ALLOW_HTTP=1) and loopback
// /private/link-local/metadata addresses (unless PLUMB_PUSH_ALLOW_PRIVATE=1),
// both when a config is saved and again right before delivery — DNS answers
// can change between the two (rebinding).

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { PushNotificationConfig, Task } from '@a2a-js/sdk';
import { InMemoryPushNotificationStore } from '@a2a-js/sdk/server';
import type { PushNotificationSender, PushNotificationStore } from '@a2a-js/sdk/server';
import { log } from './log.ts';

export class PushUrlRejectedError extends Error {
  constructor(public readonly reason: string) {
    super(`pushNotificationConfig.url rejected: ${reason}`);
  }
}

class HttpStatusError extends Error {
  constructor(public readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** A short, url-free reason for a failed delivery: never error.message, which can embed the fetched url. */
function deliveryFailureReason(error: unknown): string {
  if (error instanceof HttpStatusError) return error.message;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : error.name;
  }
  return 'unknown';
}

/** Resolves a hostname to its IP addresses. Injectable so tests can simulate DNS rebinding. */
export type PushUrlResolver = (hostname: string) => Promise<string[]>;

async function defaultResolver(hostname: string): Promise<string[]> {
  try {
    const results = await lookup(hostname, { all: true, verbatim: true });
    return results.map(r => r.address);
  } catch {
    return [];
  }
}

function isPrivateIPv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && b >= 18 && b <= 19) return true; // 198.18.0.0/15
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (incl. metadata services)
  if (a >= 224) return true; // 224.0.0.0/4 multicast, and up through 255.255.255.255
  return false;
}

/** Expands a literal IPv6 address (brackets/zone already stripped) into 8 16-bit groups. */
function expandIPv6(addr: string): number[] | null {
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): string[] => (side === '' ? [] : side.split(':'));
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];

  // An embedded IPv4 tail (e.g. ::ffff:127.0.0.1) appears as the last group of either side.
  for (const side of [left, right]) {
    const last = side[side.length - 1];
    if (last && last.includes('.')) {
      const quad = last.split('.');
      if (quad.length !== 4) return null;
      const bytes = quad.map(Number);
      if (bytes.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
      side.pop();
      side.push((((bytes[0] << 8) | bytes[1]) & 0xffff).toString(16));
      side.push((((bytes[2] << 8) | bytes[3]) & 0xffff).toString(16));
    }
  }

  const explicit = left.length + right.length;
  if (halves.length === 1) {
    if (explicit !== 8) return null;
  } else if (explicit > 8) {
    return null;
  }
  const fill = halves.length === 2 ? 8 - explicit : 0;
  const hexGroups = [...left, ...Array(fill).fill('0'), ...right];
  if (hexGroups.length !== 8) return null;

  const groups = hexGroups.map(g => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.some(Number.isNaN) ? null : groups;
}

function isPrivateIPv6(groups: number[]): boolean {
  if (groups.slice(0, 7).every(g => g === 0) && groups[7] <= 1) return true; // :: (unspecified) and ::1 (loopback)
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  // ::ffff:a.b.c.d IPv4-mapped, and the deprecated IPv4-compatible ::a.b.c.d
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 &&
      (groups[5] === 0xffff || groups[5] === 0)) {
    const b1 = groups[6] >> 8, b2 = groups[6] & 0xff, b3 = groups[7] >> 8, b4 = groups[7] & 0xff;
    return isPrivateIPv4(b1, b2, b3, b4);
  }
  return false;
}

function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    return isPrivateIPv4(parts[0], parts[1], parts[2], parts[3]);
  }
  if (version === 6) {
    const groups = expandIPv6(ip);
    return groups === null ? true : isPrivateIPv6(groups);
  }
  return true; // not a literal IP we can classify — treat as unsafe
}

/**
 * Throws PushUrlRejectedError unless `url` is https (or http with
 * PLUMB_PUSH_ALLOW_HTTP=1) and resolves only to public addresses (or
 * PLUMB_PUSH_ALLOW_PRIVATE=1 is set). `resolve` is injectable for tests and
 * for the fresh re-check immediately before delivery.
 */
export async function assertSafePushUrl(url: string, resolve: PushUrlResolver = defaultResolver): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PushUrlRejectedError('invalid_url');
  }

  const allowHttp = process.env.PLUMB_PUSH_ALLOW_HTTP === '1';
  if (parsed.protocol === 'http:') {
    if (!allowHttp) throw new PushUrlRejectedError('scheme_http_not_allowed');
  } else if (parsed.protocol !== 'https:') {
    throw new PushUrlRejectedError('scheme_not_allowed');
  }

  const allowPrivate = process.env.PLUMB_PUSH_ALLOW_PRIVATE === '1';
  if (allowPrivate) return;

  const hostname = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '');
  const addresses = isIP(hostname) ? [hostname] : await resolve(hostname);
  if (addresses.length === 0) throw new PushUrlRejectedError('dns_resolution_failed');
  if (addresses.some(isPrivateAddress)) throw new PushUrlRejectedError('private_address');
}

/** Wraps InMemoryPushNotificationStore to validate pushNotificationConfig.url at save time. */
export class GuardedPushStore implements PushNotificationStore {
  private readonly inner = new InMemoryPushNotificationStore();

  async save(taskId: string, config: PushNotificationConfig): Promise<void> {
    try {
      await assertSafePushUrl(config.url);
    } catch (error) {
      const reason = error instanceof PushUrlRejectedError ? error.reason : 'rejected';
      log('warn', 'push_rejected', { reason });
      throw error;
    }
    return this.inner.save(taskId, config);
  }

  load(taskId: string): Promise<PushNotificationConfig[]> {
    return this.inner.load(taskId);
  }

  delete(taskId: string, configId?: string): Promise<void> {
    return this.inner.delete(taskId, configId);
  }
}

const PUSH_TOKEN_HEADER = 'X-A2A-Notification-Token';
const PUSH_TIMEOUT_MS = 5000;

/**
 * Re-implements DefaultPushNotificationSender's delivery loop, but re-validates
 * each config's url with a fresh DNS lookup immediately before dispatch (DNS
 * rebinding) and sends with redirect: 'error' so a 30x can't hand off to a
 * blocked target. A rejected config is skipped, not fetched.
 */
export class GuardedPushSender implements PushNotificationSender {
  private readonly notificationChain = new Map<string, Promise<void>>();

  constructor(private readonly store: PushNotificationStore) {}

  async send(task: Task): Promise<void> {
    const configs = await this.store.load(task.id);
    if (!configs || configs.length === 0) return;

    const lastPromise = this.notificationChain.get(task.id) ?? Promise.resolve();
    const newPromise = lastPromise.then(async () => {
      await Promise.all(configs.map(config => this.dispatch(task, config)));
    });
    this.notificationChain.set(task.id, newPromise);
    return newPromise.finally(() => {
      if (this.notificationChain.get(task.id) === newPromise) {
        this.notificationChain.delete(task.id);
      }
    });
  }

  private async dispatch(task: Task, config: PushNotificationConfig): Promise<void> {
    try {
      await assertSafePushUrl(config.url);
    } catch (error) {
      const reason = error instanceof PushUrlRejectedError ? error.reason : 'rejected';
      log('warn', 'push_rejected', { reason });
      return;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.token) headers[PUSH_TOKEN_HEADER] = config.token;
      const response = await fetch(config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(task),
        signal: controller.signal,
        redirect: 'error',
      });
      if (!response.ok) {
        throw new HttpStatusError(response.status);
      }
    } catch (error) {
      log('warn', 'push_delivery_failed', {
        taskId: task.id,
        host: new URL(config.url).hostname,
        reason: deliveryFailureReason(error),
      });
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
