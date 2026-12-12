// SPDX-License-Identifier: Apache-2.0
/**
 * The connector conformance kit: what every connector, built-in or written by someone else, must do. It is plain code with no test
 * framework (any runner can call it) and no dependency, so a connector author runs the same checks the built-ins pass.
 *
 *   1. Events: only known event types with their required fields; no RUN_STARTED / RUN_FINISHED / RUN_ERROR (the hub writes those);
 *      text and tool calls are opened before they continue and closed before a successful run ends.
 *   2. Cancel: when the run's signal aborts, the run ends (it returns or throws) within a short time, even when the agent is silent.
 *   3. Failure: a failing agent makes `run` throw, with a message (not an empty RAW and a clean finish).
 *   4. Canary secrets: the harness puts distinctive secret values where the connector reads them; after every scenario none of them may
 *      appear in the events, the thrown error, what the connector logged, or any file it wrote. The values are checked as is, URL-encoded
 *      and base64 (a Basic header or a login form carries them that way). This is the check that catches a connector echoing an upstream
 *      error body that contains the request headers.
 *   5. Capabilities: the declared capability list matches the methods the connector really has (`stop`, `nudge`, `transcript`, `subagentTranscript`).
 *
 * Use it from a test:
 *
 *   const report = await runConformance({ type: 'my-agent', capabilities, canaries: [KEY], scenarios, logs: () => lines });
 *   assert.ok(report.ok, formatReport(report));
 *
 * Guide: docs/WRITING-A-CONNECTOR.md, "Conformance".
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Capability } from './connector-api.ts';
import { secretForms } from './redact.ts';
import type { Connector, RunInput } from './connector.ts';
import type { HubEventBody } from './events.ts';

/** A distinctive secret value for the harness to plant. Long and random, so it never matches ordinary text by accident. */
export const canary = (label = 'secret'): string => `CANARY-${label}-${randomBytes(9).toString('base64url')}`;

export type Scenario = {
  name: string;
  /**
   * `finish`: the run ends normally. `fail`: the run throws. `cancel`: the harness aborts the signal after `cancelAfterEvents` events
   * (default 0: right away) and the run must end within `cancelWithinMs`.
   */
  expect: 'finish' | 'fail' | 'cancel';
  /** Build a connector pointed at this scenario's backend, with the canaries in place. `teardown` closes the backend. */
  setup: () => Promise<{ connector: Connector; teardown?: () => Promise<void> | void }>;
  input?: Partial<Omit<RunInput, 'signal'>>;
  cancelAfterEvents?: number;
  cancelWithinMs?: number;
  /** Also call `transcript()` after the run (for a connector with the `readback` capability); it may return or throw, but must not leak a canary. */
  transcript?: boolean;
};

export type Submission = {
  type: string;
  capabilities: Capability[];
  /** The secret values the scenarios planted. Each must be at least 8 characters, so a match means something. */
  canaries: string[];
  scenarios: Scenario[];
  /** Everything the connector logged so far (the lines a `ctx.log` sink or the harness's `console` capture received). */
  logs?: () => string[];
  /** Directories the connector may write to; every file in them is scanned for the canaries. */
  scanDirs?: string[];
  /** The connector object used for the capability check (any scenario's works; the first one is used when absent). */
  connectorForCapabilities?: Connector;
};

export type Check = { scenario: string; check: string; ok: boolean; detail?: string };
export type Report = { type: string; ok: boolean; checks: Check[] };

const EVENT_TYPES = new Set(['RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR', 'STEP_STARTED', 'STEP_FINISHED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'TEXT_MESSAGE_SNAPSHOT', 'REASONING_CONTENT', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'ACTIVITY', 'CUSTOM', 'RAW']);
const STRING_FIELDS: Record<string, string[]> = {
  STEP_STARTED: ['name'], STEP_FINISHED: ['name'], TEXT_MESSAGE_START: ['messageId'], TEXT_MESSAGE_CONTENT: ['messageId', 'delta'], TEXT_MESSAGE_END: ['messageId'],
  TEXT_MESSAGE_SNAPSHOT: ['messageId', 'text'], REASONING_CONTENT: ['messageId', 'delta'], TOOL_CALL_START: ['toolCallId', 'name'], TOOL_CALL_ARGS: ['toolCallId', 'delta'],
  TOOL_CALL_END: ['toolCallId'], TOOL_CALL_RESULT: ['toolCallId', 'content'], ACTIVITY: ['activity'], CUSTOM: ['name'], RAW: ['source'],
};

/** The problems in an event sequence from one run (empty = fine). `finished`: the run ended normally, so everything it opened must be closed. */
export function checkEvents(events: HubEventBody[], finished: boolean): string[] {
  const out: string[] = [];
  const text = new Map<string, 'open' | 'closed'>(), tools = new Map<string, 'open' | 'closed'>();
  events.forEach((e, i) => {
    const at = `event ${i} (${(e as { type?: unknown })?.type})`;
    if (!e || typeof e !== 'object' || typeof (e as { type?: unknown }).type !== 'string') { out.push(`${at}: not an event object`); return; }
    if (!EVENT_TYPES.has(e.type)) { out.push(`${at}: unknown event type`); return; }
    if (e.type === 'RUN_STARTED' || e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR') { out.push(`${at}: a connector must not emit it (the hub does; throw to fail)`); return; }
    for (const f of STRING_FIELDS[e.type] ?? []) if (typeof (e as unknown as Record<string, unknown>)[f] !== 'string') out.push(`${at}: field "${f}" must be a string`);
    const r = e as unknown as Record<string, string>;
    switch (e.type) {
      case 'TEXT_MESSAGE_START': if (text.get(r.messageId!) === 'open') out.push(`${at}: message ${r.messageId} started twice`); text.set(r.messageId!, 'open'); break;
      case 'TEXT_MESSAGE_CONTENT': if (text.get(r.messageId!) !== 'open') out.push(`${at}: content for message ${r.messageId} that is not open`); break;
      case 'TEXT_MESSAGE_END': if (text.get(r.messageId!) !== 'open') out.push(`${at}: end of message ${r.messageId} that is not open`); text.set(r.messageId!, 'closed'); break;
      case 'TOOL_CALL_START': if (tools.get(r.toolCallId!) === 'open') out.push(`${at}: tool call ${r.toolCallId} started twice`); tools.set(r.toolCallId!, 'open'); break;
      case 'TOOL_CALL_ARGS': if (tools.get(r.toolCallId!) !== 'open') out.push(`${at}: arguments for tool call ${r.toolCallId} that is not open`); break;
      case 'TOOL_CALL_END': if (tools.get(r.toolCallId!) !== 'open') out.push(`${at}: end of tool call ${r.toolCallId} that is not open`); tools.set(r.toolCallId!, 'closed'); break;
      case 'TOOL_CALL_RESULT': if (!tools.has(r.toolCallId!)) out.push(`${at}: result for tool call ${r.toolCallId} that never started`); break;
    }
  });
  if (finished) {
    for (const [id, s] of text) if (s === 'open') out.push(`message ${id} was left open at the end of the run`);
    for (const [id, s] of tools) if (s === 'open') out.push(`tool call ${id} was left open at the end of the run`);
  }
  return out;
}

function filesUnder(dir: string, depth = 0): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const p = join(dir, n);
    try { const s = statSync(p); if (s.isDirectory()) { if (depth < 4) out.push(...filesUnder(p, depth + 1)); } else if (s.size < 5_000_000) out.push(p); } catch { /* vanished */ }
  }
  return out;
}

/** Where a canary shows up in the text, as a short description (never the value), or undefined. */
function leak(text: string, canaries: string[]): string | undefined {
  for (let i = 0; i < canaries.length; i++) for (const f of secretForms(canaries[i]!)) if (text.includes(f)) return `canary #${i + 1} (${f === canaries[i] ? 'plain' : 'encoded'})`;
  return undefined;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run one scenario: collect the events, the error and the timing. */
async function runScenario(s: Scenario): Promise<{ events: HubEventBody[]; error?: Error; ended: 'finished' | 'threw' | 'timeout'; ms: number; transcript?: unknown; transcriptError?: Error; connector: Connector; teardown?: () => Promise<void> | void }> {
  const { connector, teardown } = await s.setup();
  const ac = new AbortController();
  const events: HubEventBody[] = [];
  const t0 = Date.now();
  const limit = s.expect === 'cancel' ? (s.cancelWithinMs ?? 2000) : 20_000;
  let error: Error | undefined;
  let ended: 'finished' | 'threw' | 'timeout' = 'finished';
  const input: RunInput = { threadId: 'conf-thread', runId: 'conf-run', message: 'conformance probe', history: [], ...s.input, signal: ac.signal };
  const afterEvents = s.cancelAfterEvents ?? 0;
  let abortedAt = 0;
  if (s.expect === 'cancel' && afterEvents === 0) { ac.abort(); abortedAt = Date.now(); }
  const drive = (async () => {
    try { for await (const e of connector.run(input)) { events.push(e); if (s.expect === 'cancel' && !ac.signal.aborted && events.length >= afterEvents) { ac.abort(); abortedAt = Date.now(); } } } catch (e) { error = e instanceof Error ? e : new Error(String(e)); ended = 'threw'; }
  })();
  // For a cancel scenario the clock starts at the abort; otherwise it is the run's own limit.
  const done = await Promise.race([drive.then(() => 'done' as const), (async () => { while (true) { await sleep(25); const started = s.expect === 'cancel' ? abortedAt : t0; if (started && Date.now() - started > limit) return 'late' as const; } })()]);
  if (done === 'late') ended = 'timeout';
  let transcript: unknown, transcriptError: Error | undefined;
  if (s.transcript && connector.transcript) { try { transcript = await connector.transcript('conf-thread'); } catch (e) { transcriptError = e instanceof Error ? e : new Error(String(e)); } }
  return { events, ...(error ? { error } : {}), ended, ms: Date.now() - t0, ...(transcript !== undefined ? { transcript } : {}), ...(transcriptError ? { transcriptError } : {}), connector, ...(teardown ? { teardown } : {}) };
}

/** Run every check on a connector. Never throws for a connector's failure: the failure is a failed check. */
export async function runConformance(sub: Submission): Promise<Report> {
  const checks: Check[] = [];
  const add = (scenario: string, check: string, ok: boolean, detail?: string) => checks.push({ scenario, check, ok, ...(detail ? { detail } : {}) });
  for (const [i, c] of sub.canaries.entries()) if (c.length < 8) add('(setup)', 'canary length', false, `canary #${i + 1} is shorter than 8 characters: use canary()`);
  let firstConnector: Connector | undefined = sub.connectorForCapabilities;

  for (const s of sub.scenarios) {
    let r: Awaited<ReturnType<typeof runScenario>> | undefined;
    try { r = await runScenario(s); } catch (e) { add(s.name, 'setup', false, `the scenario could not start: ${(e as Error).message}`); continue; }
    try {
      firstConnector ??= r.connector;
      // 1. events
      const problems = checkEvents(r.events, r.ended === 'finished' && s.expect !== 'cancel');
      add(s.name, 'events', problems.length === 0, problems.slice(0, 5).join('; ') || undefined);
      // 2/3. the end of the run
      if (s.expect === 'finish') add(s.name, 'finishes', r.ended === 'finished', r.ended === 'threw' ? `threw: ${r.error?.message.slice(0, 120)}` : r.ended === 'timeout' ? 'did not end' : undefined);
      if (s.expect === 'fail') add(s.name, 'fails with a message', r.ended === 'threw' && !!r.error?.message.trim(), r.ended === 'threw' ? (r.error?.message.trim() ? undefined : 'threw an error with no message') : r.ended === 'finished' ? 'finished although the agent failed (a failure must throw)' : 'did not end');
      if (s.expect === 'cancel') add(s.name, `ends within ${s.cancelWithinMs ?? 2000} ms of cancel`, r.ended !== 'timeout', r.ended === 'timeout' ? 'still running after the signal aborted' : undefined);
      // 4. canaries
      const hay: [string, string][] = [['the events', JSON.stringify(r.events)]];
      if (r.error) hay.push(['the error', `${r.error.message}\n${r.error.stack ?? ''}`]);
      if (r.transcript !== undefined) hay.push(['the transcript', JSON.stringify(r.transcript)]);
      if (r.transcriptError) hay.push(['the transcript error', r.transcriptError.message]);
      if (sub.logs) hay.push(['the log', sub.logs().join('\n')]);
      for (const d of sub.scanDirs ?? []) for (const f of filesUnder(d)) { try { hay.push([`file ${f.slice(d.length + 1)}`, readFileSync(f, 'utf8')]); } catch { /* binary or unreadable */ } }
      const found = hay.map(([where, text]) => { const l = leak(text, sub.canaries); return l ? `${l} in ${where}` : undefined; }).filter(Boolean);
      add(s.name, 'no secret leaks', found.length === 0, found.join('; ') || undefined);
    } finally { try { r.connector.close?.(); await r.teardown?.(); } catch { /* teardown best effort */ } }
  }

  // 5. capabilities against the methods
  if (firstConnector) {
    const c = firstConnector as unknown as Record<string, unknown>;
    const has = (m: string) => typeof c[m] === 'function';
    for (const [cap, method] of [['stop', 'stop'], ['nudge', 'nudge'], ['readback', 'transcript'], ['subagents', 'subagentTranscript']] as const) {
      const declared = sub.capabilities.includes(cap);
      add('(declaration)', `capability ${cap}`, declared === has(method), declared === has(method) ? undefined : declared ? `declares "${cap}" but has no ${method}()` : `has ${method}() but does not declare "${cap}"`);
    }
    add('(declaration)', 'one history model', !(sub.capabilities.includes('history-hub') && sub.capabilities.includes('history-agent')), 'history-hub and history-agent exclude each other');
  }
  return { type: sub.type, ok: checks.every((c) => c.ok), checks };
}

/** The failed checks (or all of them with `all`), one line each, for a test's failure message or a terminal. */
export function formatReport(r: Report, all = false): string {
  const rows = r.checks.filter((c) => all || !c.ok);
  return [`${r.type}: ${r.ok ? 'conforms' : 'does NOT conform'} (${r.checks.filter((c) => c.ok).length}/${r.checks.length} checks)`, ...rows.map((c) => `  ${c.ok ? 'ok  ' : 'FAIL'} [${c.scenario}] ${c.check}${c.detail ? `: ${c.detail}` : ''}`)].join('\n');
}
