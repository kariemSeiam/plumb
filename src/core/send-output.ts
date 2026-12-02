// PLUMB — text extraction for `plumb send`
// Pure function so the failure-path fix (t_0a0e07c0) can be pinned without
// spinning up a server: a task result in a terminal failed/rejected state
// carries its text in status.message.parts, not result.parts or
// status.artifacts.

export interface SendOutput {
  text: string;
  /** True when the result is a task that ended in 'failed' or 'rejected'. */
  isFailure: boolean;
}

function extractTextParts(parts: unknown[], requireTextKind: boolean): string {
  const out: string[] = [];
  for (const part of parts) {
    const p = part as Record<string, unknown>;
    if ((!requireTextKind || p.kind === 'text') && typeof p.text === 'string') {
      out.push(p.text);
    }
  }
  return out.join('');
}

export function extractSendOutput(result: Record<string, unknown> | undefined): SendOutput {
  if (!result) return { text: '', isFailure: false };

  if (Array.isArray(result.parts)) {
    // message-kind: result.parts[{kind, text}]
    return { text: extractTextParts(result.parts, true), isFailure: false };
  }

  const status = result.status as Record<string, unknown> | undefined;
  if (status) {
    const state = status.state as string | undefined;
    if (state === 'failed' || state === 'rejected') {
      // task-kind, terminal failure: status.message.parts[{kind, text}]
      const message = status.message as Record<string, unknown> | undefined;
      const text = Array.isArray(message?.parts) ? extractTextParts(message.parts, true) : '';
      return { text, isFailure: true };
    }

    // task-kind: result.status.artifacts[{parts:[{text}]}]
    if (Array.isArray(status.artifacts)) {
      const parts: string[] = [];
      for (const artifact of status.artifacts) {
        const a = artifact as Record<string, unknown>;
        if (Array.isArray(a.parts)) parts.push(extractTextParts(a.parts, false));
      }
      return { text: parts.join(''), isFailure: false };
    }
  }

  return { text: '', isFailure: false };
}
