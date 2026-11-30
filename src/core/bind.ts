// PLUMB — bind-host resolver
// Shared by `plumb wrap` and `plumb fleet up`: default to loopback, refuse
// a non-loopback bind unless an API key is set (unauthenticated + reachable
// from the network is the failure mode this guards against).

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export interface BindResolution {
  host: string;
  refused: boolean;
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

export function resolveBindHost(host: string | undefined, hasKey: boolean): BindResolution {
  const resolved = host ?? '127.0.0.1';
  return { host: resolved, refused: !isLoopbackHost(resolved) && !hasKey };
}
