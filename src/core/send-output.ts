// PLUMB — text extraction for `plumb send`
// Pure function so the failure-path fix (t_0a0e07c0) can be pinned without
// spinning up a server: a task result in a terminal failed/rejected state
// carries its text in status.message.parts, not result.parts or
// status.artifacts.

export interface SendOutput {
  text: string;
  /** True when the result is a task that ended in 'failed', 'rejected' or 'canceled'. */
  isFailure: boolean;
  /** True when the result matched a known shape; false means the caller should fall back to the raw envelope. */
  matched: boolean;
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
  if (!result) return { text: '', isFailure: false, matched: false };

  if (Array.isArray(result.parts)) {
    // message-kind: result.parts[{kind, text}]. A reply made only of file/data
    // parts has no text part at all — fall back to the raw envelope rather
    // than printing a blank line for output that was never text.
    const hasTextPart = result.parts.some((part) => (part as Record<string, unknown>).kind === 'text');
    return { text: extractTextParts(result.parts, true), isFailure: false, matched: hasTextPart };
  }

  const status = result.status as Record<string, unknown> | undefined;
  if (status) {
    const state = status.state as string | undefined;
    if (state === 'failed' || state === 'rejected' || state === 'canceled') {
      // task-kind, terminal failure/cancellation: status.message.parts[{kind, text}]
      const message = status.message as Record<string, unknown> | undefined;
      const text = Array.isArray(message?.parts) ? extractTextParts(message.parts, true) : '';
      return { text, isFailure: true, matched: true };
    }

    // task-kind: result.status.artifacts[{parts:[{text}]}]
    if (Array.isArray(status.artifacts)) {
      const parts: string[] = [];
      for (const artifact of status.artifacts) {
        const a = artifact as Record<string, unknown>;
        if (Array.isArray(a.parts)) parts.push(extractTextParts(a.parts, false));
      }
      return { text: parts.join(''), isFailure: false, matched: true };
    }
  }

  return { text: '', isFailure: false, matched: false };
}
