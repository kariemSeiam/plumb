// PLUMB — Claude Adapter
// Wraps `claude --print --output-format stream-json --verbose`. Streaming JSONL.
// Maps system/rate-limit frames to ledger logs. Captures assistant messages and results.
// Uses shared stream-json parser for content extraction.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentAdapter, AgentTask, AdapterEvent, DetectionResult, PlumbConfig } from '../types.ts';
import { tryParseLine, extractContentText, extractContentThinking, textDelta, thinkingEvent, statusEvent, errorEvent } from './stream-json.ts';
import type { ContentBlockEvent } from './stream-json.ts';
import { detectBinary } from './detect.ts';

export class ClaudeAdapter implements AgentAdapter {
  readonly id = 'claude';
  readonly binary = 'claude';
  readonly tier = 1 as const;
  readonly displayName = 'Claude';
  readonly mode = 'oneshot' as const;

  skills = [
    { id: 'code', name: 'Code generation and editing', tags: ['code', 'edit', 'write'] },
    { id: 'bash', name: 'Execute shell commands', tags: ['bash', 'shell', 'terminal'] },
    { id: 'read', name: 'Read files', tags: ['read', 'file'] },
    { id: 'web', name: 'Web search and fetch', tags: ['web', 'search', 'fetch'] },
  ];

  buildArgs(_task: AgentTask, _config: PlumbConfig): string[] {
    return ['--print', '--output-format', 'stream-json', '--verbose'];
  }

  formatInput(task: AgentTask): string {
    return task.message + '\n';
  }

  parseLine(line: string): AdapterEvent[] {
    const { json, raw } = tryParseLine(line);
    if (!json) {
      if (!raw) return [];
      return [textDelta(raw + '\n')];
    }

    // Keep the raw frame in the ledger so quota pressure is visible to operators
    if (json.type === 'rate_limit_event' || json.type === 'system') {
      return [{ type: 'log', level: 'warn', text: JSON.stringify(json) }];
    }

    // Assistant message — extract text content and thinking
    if (json.type === 'assistant') {
      const events: AdapterEvent[] = [];
      const thought = extractContentThinking(json as ContentBlockEvent);
      if (thought) events.push(thinkingEvent(thought));
      const extracted = extractContentText(json as ContentBlockEvent);
      if (extracted) events.push(textDelta(extracted));
      return events;
    }

    if (json.type === 'result') {
      if (json.is_error || json.error) {
        return [errorEvent(json.error ?? 'Unknown error')];
      }
      return [statusEvent('completed')];
    }

    if (json.type === 'error') {
      return [errorEvent(String(json.error ?? json.message ?? 'Unknown error'))];
    }

    return [];
  }

  detect(): Promise<DetectionResult | null> {
    return detectBinary('claude', 1, 'stream-json');
  }
}