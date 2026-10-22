/**
 * Synthetic Claude Code transcripts for the incremental-archiving tests
 * (docs/ticket-transcript-rearchive-cost.md §9). Committed on purpose: they
 * cover each parser feature WITHOUT any real conversation content (§7.4).
 *
 * Each builder returns JSONL lines (no trailing newline per line). Use
 * `toJsonl(lines)` to get file content.
 */

let clock = Date.UTC(2026, 9, 1, 9, 0, 0);
const ts = () => new Date((clock += 1000)).toISOString();
let uuidN = 0;
const uuid = (p = 'e') => `${p}-${++uuidN}`;

export function resetSynthetic(): void {
  clock = Date.UTC(2026, 9, 1, 9, 0, 0);
  uuidN = 0;
}

const j = (o: unknown) => JSON.stringify(o);

export function userPrompt(text: string, extra: Record<string, unknown> = {}): string {
  return j({ type: 'user', timestamp: ts(), uuid: uuid('u'), message: { role: 'user', content: text }, ...extra });
}

export function userArrayPrompt(blocks: unknown[]): string {
  return j({ type: 'user', timestamp: ts(), uuid: uuid('u'), message: { role: 'user', content: blocks } });
}

export function usage(input: number, output: number, cacheRead = 0, split = true) {
  return split
    ? { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 30, cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 } }
    : { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 30 };
}

export function assistantText(msgId: string, text: string, opts: { output?: number; sidechain?: boolean; model?: string } = {}): string {
  return j({
    type: 'assistant', timestamp: ts(), uuid: uuid('a'), ...(opts.sidechain ? { isSidechain: true } : {}),
    message: { id: msgId, role: 'assistant', model: opts.model ?? 'claude-opus-4-8', content: [{ type: 'text', text }], usage: usage(100, opts.output ?? 50, 1000) },
  });
}

export function assistantToolUse(msgId: string, name: string, input: Record<string, unknown>, toolId: string, output = 20): string {
  return j({
    type: 'assistant', timestamp: ts(), uuid: uuid('a'),
    message: { id: msgId, role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: toolId, name, input }], usage: usage(120, output, 2000) },
  });
}

export function toolResult(toolId: string, content: unknown = 'ok', extra: Record<string, unknown> = {}): string {
  return j({ type: 'user', timestamp: ts(), uuid: uuid('u'), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content }] }, ...extra });
}

export function systemLine(): string {
  return j({ type: 'system', subtype: 'turn_duration', timestamp: ts(), uuid: uuid('s'), durationMs: 1234 });
}

export function compactionSummary(): string {
  return userPrompt('This session is being continued from a previous conversation that ran out of context. Summary: …');
}

export function taskNotification(): string {
  return userPrompt('<task-notification><task-id>bg-1</task-id><status>completed</status></task-notification>');
}

export function interrupt(): string {
  return userArrayPrompt([{ type: 'text', text: '[Request interrupted by user]' }]);
}

/** ~1.2 KB of fake base64 so the scrubber has something to strip. */
export const FAKE_PNG = 'iVBORw0KGgo' + 'A'.repeat(1200);

export function imagePrompt(text: string): string {
  return userArrayPrompt([
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: FAKE_PNG } },
    { type: 'text', text },
  ]);
}

export function toJsonl(lines: string[], eol = '\n'): string {
  return lines.map(l => l + eol).join('');
}

/** One ordinary turn: prompt, tool call, result, final text (streamed twice). */
export function turn(n: number, text = `prompt ${n}`): string[] {
  const id = `msg_${n}`;
  const tool = `toolu_${n}`;
  return [
    userPrompt(text),
    assistantToolUse(`${id}_t`, 'Edit', { file_path: `/src/f${n}.ts` }, tool),
    toolResult(tool),
    assistantText(id, `answer ${n} — ünïcødé ✓ 🚀 Привет`, { output: 10 }),
    assistantText(id, `answer ${n} — ünïcødé ✓ 🚀 Привет`, { output: 40 + n }), // streaming repeat, same id
    systemLine(),
  ];
}

/** An AskUserQuestion exchange: question in one place, answer later. */
export function askExchange(n: number): { question: string[]; answer: string[] } {
  const tool = `toolu_ask_${n}`;
  const questions = [{ question: `Pick ${n}?`, header: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }];
  return {
    question: [
      assistantText(`msg_askpre_${n}`, `Let me ask ${n}.`),
      assistantToolUse(`msg_ask_${n}`, 'AskUserQuestion', { questions }, tool),
    ],
    answer: [
      toolResult(tool, `Your questions have been answered: "Pick ${n}?"="A". You can now continue with these answers in mind.`,
        { toolUseResult: { questions, answers: { [`Pick ${n}?`]: 'A' } } }),
      assistantText(`msg_askpost_${n}`, `You picked A (${n}).`),
    ],
  };
}

/**
 * A session exercising every feature in §9's fixture list. Returned as a list
 * of SEGMENTS so a test can append them pass by pass; segment boundaries are
 * where "a pass ran" in the deterministic tests (random tests cut anywhere).
 */
export function kitchenSinkSegments(): string[][] {
  resetSynthetic();
  // Built strictly in order, so timestamps increase down the file.
  const segs: string[][] = [];
  segs.push([...turn(1, 'first prompt — the label')]);
  segs.push([...turn(2)]);
  segs.push([compactionSummary()]); // compaction exactly at a pass boundary
  segs.push([...turn(3)]);
  const ask1 = askExchange(1);
  segs.push([...ask1.question]); // question in this pass…
  segs.push([...ask1.answer]); // …answer in the next (built later, so later timestamps)
  segs.push([assistantToolUse('msg_toolonly', 'Bash', { command: 'ls' }, 'toolu_to'), toolResult('toolu_to')]); // tool-only assistant message
  segs.push([taskNotification(), assistantText('msg_notify', 'Background task finished.')]);
  segs.push([userPrompt('do the long thing'), assistantText('msg_long', 'working'), interrupt()]);
  segs.push([assistantText('msg_side_1', 'subagent says hi', { sidechain: true }), assistantText('msg_side_2', 'subagent done', { sidechain: true })]); // inline sidechain
  segs.push([imagePrompt('what is in this image?'), assistantText('msg_img', 'A picture.')]);
  // One turn spanning many passes:
  segs.push([userPrompt('a very long turn')]);
  segs.push([assistantToolUse('msg_lt_1', 'Read', { file_path: '/a' }, 'toolu_lt1'), toolResult('toolu_lt1')]);
  segs.push([assistantToolUse('msg_lt_2', 'Write', { file_path: '/b' }, 'toolu_lt2'), toolResult('toolu_lt2')]);
  segs.push([assistantText('msg_lt_3', 'halfway')]);
  segs.push([assistantText('msg_lt_3', 'halfway — done', { output: 99 })]);
  segs.push([...turn(4)]);
  return segs;
}

/** Edge-case lines: CRLF, blank lines, an unparseable line. */
export function edgeCaseContent(): string {
  resetSynthetic();
  const a = toJsonl(turn(1), '\r\n');
  const b = '\n\n   \n';
  const c = '{"type":"user", this is not json\n';
  const d = toJsonl(turn(2));
  return a + b + c + d;
}
