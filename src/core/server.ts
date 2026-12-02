// PLUMB — Server
// Express + @a2a-js/sdk. Agent Card. JSON-RPC. REST. Health.
// Derived from prior bridge layout: Plumb naming, ledger injection, no vendor IDE coupling.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import express from 'express';
import { DefaultRequestHandler } from '@a2a-js/sdk/server';
import type { User } from '@a2a-js/sdk/server';
import {
  agentCardHandler,
  jsonRpcHandler,
  restHandler,
} from '@a2a-js/sdk/server/express';
import type { AgentAdapter, PlumbConfig } from '../types.ts';
import { Ledger } from './ledger.ts';
import { PlumbExecutor } from './executor.ts';
import { PlumbTaskStore } from './task-store.ts';
import { writeRegistration } from './registry.ts';
import { GuardedPushStore, GuardedPushSender } from './push-guard.ts';
import { a2aVersionMiddleware, jsonRpcParseErrorMiddleware, messageIdMiddleware, SUPPORTED_VERSIONS } from './a2a-v1.ts';
import { scanForInterrupted, writeInterruptedEvents } from './crash-resume.ts';
import { log } from './log.ts';

/**
 * Derive the A2A `User` for a request — sha256 of the presented bearer token,
 * or 'anon' only when no apiKey is configured at all (SPEC.md: idempotency
 * scope). A missing Authorization header with an apiKey set still hashes the
 * empty string; it never falls back to 'anon', which would collapse into the
 * no-apiKey identity.
 */
export function deriveCallerUser(apiKey: string | undefined, authHeader: string | undefined): User {
  if (!apiKey) return { isAuthenticated: false, userName: 'anon' };
  const header = authHeader ?? '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
  return { isAuthenticated: true, userName: createHash('sha256').update(token).digest('hex') };
}

let _pkgVersion: string | undefined;
function getPackageVersion(): string {
  if (_pkgVersion !== undefined) return _pkgVersion;
  try {
    const { readFileSync } = require('node:fs');
    const pkg = JSON.parse(readFileSync('./package.json', 'utf8'));
    _pkgVersion = pkg.version ?? '0.0.0';
  } catch {
    _pkgVersion = '0.0.0';
  }
  return _pkgVersion!;
}

export function createPlumbServer(config: PlumbConfig & { adapter: AgentAdapter }) {
  const { adapter, port } = config;
  const name = config.name ?? `${adapter.displayName}-plumb`;
  const ledger = new Ledger();

  const agentCard = {
    name,
    description: `${adapter.displayName} via plumb — A2A bridge`,
    protocolVersion: '0.3.0',
    version: getPackageVersion(),
    url: process.env.PLUMB_PUBLIC_URL ?? `http://localhost:${port}`,
    capabilities: { streaming: true, pushNotifications: true },
    // v1.0 discovery; the top-level url/protocolVersion above stay for v0.3 clients.
    supportedInterfaces: [...SUPPORTED_VERSIONS].reverse().map(v => ({
      url: `${process.env.PLUMB_PUBLIC_URL ?? `http://localhost:${port}`}/a2a/jsonrpc`,
      protocolBinding: 'JSONRPC',
      protocolVersion: v,
    })),
    skills: adapter.skills.map(s => ({ ...s, description: s.name })),
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    metadata: {
      bridge: 'plumb',
      tier: adapter.tier,
      mode: adapter.mode,
      ledger: ledger.getPath(),
    },
  };

  // ─── Crash resume ───────────────────────────────────────────────
  // Scan ledger for tasks that were running when the server died.
  // Must run BEFORE accepting new tasks.
  const ledgerDir = '.plumb/ledger';
  const crashResumeResult = scanForInterrupted(ledgerDir);
  if (crashResumeResult.interruptedCount > 0) {
    // We need a temporary append function since ledger is created before executor
    const tempAppend = (event: Record<string, unknown>) => {
      try {
        const { appendFileSync } = require('node:fs');
        const { join } = require('node:path');
        const today = new Date().toISOString().slice(0, 10);
        const p = join(ledgerDir, `${today}.jsonl`);
        appendFileSync(p, JSON.stringify(event) + '\n');
      } catch { /* non-fatal */ }
    };
    writeInterruptedEvents(tempAppend, crashResumeResult);
    log('warn', 'crash_resume_complete', {
      interruptedCount: crashResumeResult.interruptedCount,
    });
  }

  const executor = new PlumbExecutor(adapter, config, ledger);
  const taskStore = new PlumbTaskStore({ maxTasks: 100, completedRetentionMinutes: 60 });
  const pushStore = new GuardedPushStore();
  const requestHandler = new DefaultRequestHandler(
    agentCard, taskStore, executor, undefined, pushStore, new GuardedPushSender(pushStore),
  );

  // Periodic cleanup: evict terminal tasks past retention window every 5 min
  const cleanupInterval = setInterval(() => {
    taskStore.cleanupStaleCompleted();
  }, 5 * 60 * 1000);
  // Don't hold the process open
  if (cleanupInterval.unref) cleanupInterval.unref();

  const startTime = Date.now();

  // Register in the filesystem registry
  const pid = process.pid;
  try {
    writeRegistration({
      name,
      port,
      pid,
      adapter: adapter.id,
      mode: adapter.mode,
      tier: adapter.tier,
      uptime: Date.now(),
      healthUrl: `http://localhost:${port}/health`,
      agentCardUrl: `http://localhost:${port}/.well-known/agent-card.json`,
      jsonrpcUrl: `http://localhost:${port}/a2a/jsonrpc`,
    });
  } catch { /* non-fatal */ }

  return {
    executor,
    agentCard,
    ledger,
    taskStore,
    /** Name used for registry. Call unregister() during shutdown. */
    registryName: name,
    setupApp: (app: express.Express) => {
      app.use(express.json({ limit: `${config.maxRequestBytes ?? 10_485_760}` })); // Default 10MB
      // Scoped to /a2a/jsonrpc: a malformed body here answers -32700 in the body, not Express's
      // default HTML error page. REST and every other path keep Express's defaults.
      app.use('/a2a/jsonrpc', jsonRpcParseErrorMiddleware());

      // Public — Agent Card and health MUST be unauthenticated (A2A spec)
      app.use('/.well-known/agent-card.json', agentCardHandler({ agentCardProvider: requestHandler }));
      app.get('/.well-known/agent.json', (_req: Request, res: Response) => {
        res.redirect('/.well-known/agent-card.json');
      });
      app.get('/health', (_req: Request, res: Response) => {
        const breakerDiag = executor.breaker.getDiagnostics();
        const health: Record<string, unknown> = {
          status: 'ok',
          agent: name,
          adapter: adapter.id,
          mode: adapter.mode,
          tier: adapter.tier,
          ledger: ledger.getPath(),
          ledgerEntries: ledger.getEntryCount(),
          uptime: Math.floor((Date.now() - startTime) / 1000),
          breaker: {
            state: breakerDiag.state,
            failuresInWindow: breakerDiag.failuresInWindow,
            totalSuccesses: breakerDiag.totalSuccesses,
            totalFailures: breakerDiag.totalFailures,
            threshold: breakerDiag.threshold,
          },
          interrupted: {
            count: crashResumeResult.interruptedCount,
            taskIds: crashResumeResult.taskIds.slice(0, 20), // Cap at 20 for response size
          },
        };
        const alive = executor.isPersistentAlive();
        if (alive !== null) {
          health.agentAlive = alive;
        }
        res.json(health);
      });

      // Auth gate — protects A2A endpoints
      if (config.apiKey) {
        // Key-based auth: reject if Bearer token doesn't match
        const expected = Buffer.from(`Bearer ${config.apiKey}`);
        app.use((req: Request, res: Response, next: NextFunction) => {
          const header = req.headers.authorization ?? '';
          const given = Buffer.from(header);
          if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
            return res.status(401).json({ error: { message: 'Unauthorized' } });
          }
          next();
        });
      } else if (config.denyWithoutKey) {
        // Deny mode: reject all requests without a key
        app.use((_req: Request, res: Response) => {
          res.status(401).json({ error: { message: 'Unauthorized — no API key configured, deny mode active' } });
        });
      }

      // Origin check — blocks DNS-rebinding / browser-driven cross-origin calls.
      // Default allowlist is empty: any request carrying an Origin header is rejected.
      const allowedOrigins = new Set(config.allowedOrigins ?? []);
      app.use('/a2a', (req: Request, res: Response, next: NextFunction) => {
        const origin = req.headers.origin;
        if (origin !== undefined && !allowedOrigins.has(origin)) {
          return res.status(403).json({ error: { message: 'Origin not allowed' } });
        }
        next();
      });

      // A2A endpoints — userBuilder derives callerIdentity for idempotency scoping
      // (SPEC.md: sha256 of the presented bearer token, or 'anon' with no apiKey).
      const userBuilder = async (req: Request): Promise<User> =>
        deriveCallerUser(config.apiKey, req.headers.authorization);
      app.use('/a2a/jsonrpc', a2aVersionMiddleware(taskStore));
      app.use('/a2a/jsonrpc', messageIdMiddleware());
      app.use('/a2a/jsonrpc', jsonRpcHandler({ requestHandler, userBuilder }));
      app.use('/a2a/rest', restHandler({ requestHandler, userBuilder }));
    },
  };
}
