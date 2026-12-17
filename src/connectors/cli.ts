// SPDX-License-Identifier: Apache-2.0
import { AgentBusyError, type AgentConfig, type Connector, type ConnectorFactory, type RunInput } from '../core/connector.ts';
import { secret } from '../core/config.ts';
import { detectedWindow, lookupAnthropicWindow, lookupContextWindow } from '../core/context-window.ts';
import { guardedFetch } from '../core/netguard.ts';
import { safeUrlText, scrub } from '../core/redact.ts';
import type { HubEventBody } from '../core/events.ts';
import { createParser, PRESET_IDS } from './cli-parsers.ts';
import { modelChoices, modelFor } from './chat-model.ts';

/**
 * Command-line coding agents (Codex, Qwen Code, OpenCode) through the Tropilla runner (docs/RUNNER.md).
 *
 * The hub never starts a process: this connector asks the runner sidecar for a run (a preset name, the prompt, a model and the gateway the
 * agent talks to), reads the NDJSON frames it streams back (`out` and `err` lines of the CLI, then `exit`) and turns the CLI's own JSON event
 * lines into hub events with the parser of the preset (src/connectors/cli-parsers.ts). Aborting the run closes the connection, which makes
 * the runner kill the CLI's whole process group; `stop` asks it to as well.
 *
 * The agent keeps a session per chat where the CLI supports resuming: the first run's session id is remembered (in memory) per thread and
 * passed to the next run. When it is not known (the hub restarted), the earlier turns are put in front of the new message instead.
 *
 * options: runnerUrl (the runner, for example http://tropilla-runner:8790), runnerToken | runnerTokenEnv, preset (codex | qwen-code | opencode | claude-code, docs/RUNNER.md),
 * model (a model name your gateway serves), chatModels (the models a chat may pick from; the runner's gateway key must allow each), gatewayUrl (the OpenAI-compatible endpoint the CLI uses, including /v1), apiKey | apiKeyEnv (the
 * key for that gateway; a user-scope secret), project (the workspace folder name, default "default"), timeoutSeconds (default 900),
 * options (extra, preset-specific settings such as codex "wireApi").
 */
const NO_PROMPT = 'nothing to run: the message is empty';

type Active = { runId?: string; abort: AbortController };

export const cli: ConnectorFactory = (agent: AgentConfig): Connector => {
  const o = agent.options;
  const preset = String(o.preset || '');
  const runnerUrl = String(o.runnerUrl || '').replace(/\/$/, '');
  const runnerToken = secret(o, 'runnerToken') || '';
  const apiKey = secret(o, 'apiKey') || '';
  const clean = (s: string) => scrub(s, [runnerToken, apiKey]);
  const sessions = new Map<string, string>(); // thread id -> the CLI's own session id
  const active = new Map<string, Active>();
  const headers = () => ({ 'content-type': 'application/json', authorization: `Bearer ${runnerToken}` });
  // The model's context window, asked of the gateway the CLI uses (card 41): the Anthropic Models API for claude-code, otherwise a vLLM
  // model list or a LiteLLM model info. The hub must be able to reach that gateway too; when it cannot, the meter shows used tokens only.
  const gatewayUrl = String(o.gatewayUrl || ''), model = String(o.model || '');
  const window = detectedWindow((signal) => (!gatewayUrl || !model ? Promise.resolve(undefined)
    : preset === 'claude-code' ? lookupAnthropicWindow(gatewayUrl, model, apiKey, undefined, { signal })
    : lookupContextWindow(gatewayUrl, model, apiKey ? { authorization: `Bearer ${apiKey}` } : {}, { signal })));

  return {
    contextWindow: () => window.get(),
    async chatChoices(field) { return field === 'model' ? modelChoices(o, String(o.model || '')) : undefined; },
    async *run(input: RunInput): AsyncGenerator<HubEventBody> {
      if (!PRESET_IDS.includes(preset)) throw new Error(`unknown preset ${JSON.stringify(preset.slice(0, 40))}: choose one of ${PRESET_IDS.join(', ')} in this agent's settings`);
      if (!runnerUrl) throw new Error('no runner configured: set runnerUrl in this agent\'s settings (docs/RUNNER.md)');
      if (!runnerToken) throw new Error('no runner token: set runnerToken (or runnerTokenEnv) in this agent\'s settings');
      if (!input.message.trim()) throw new Error(NO_PROMPT);
      const pick = modelFor(input, o, String(o.model || ''));
      if (pick.note) yield { type: 'ACTIVITY', activity: pick.note };
      if (pick.chosen) yield { type: 'CUSTOM', name: 'model', value: pick.chosen };
      const known = sessions.get(input.threadId);
      let prompt = input.message;
      if (!known && input.history.length) {
        prompt = `Earlier in this conversation:\n${input.history.map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`).join('\n\n')}\n\nNew message from the user:\n${input.message}`.slice(0, 150_000);
      }
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      input.signal.addEventListener('abort', onAbort, { once: true });
      if (input.signal.aborted) { input.signal.removeEventListener('abort', onAbort); throw new Error('cancelled'); } // a signal that was aborted before the run began never fires
      const slot: Active = { abort: ctl }; active.set(input.threadId, slot);
      const parser = createParser(preset, input.runId);
      const stderr: string[] = [];
      let exit: { code: number | null; signal: string | null; reason: string } | undefined;
      let anyOutput = false;
      try {
        let res: Response;
        try {
          res = await guardedFetch(`${runnerUrl}/v1/runs`, {
            method: 'POST', signal: ctl.signal, headers: headers(),
            body: JSON.stringify({
              preset, prompt, model: pick.model, baseUrl: String(o.gatewayUrl || ''), apiKey,
              sessionId: known, workspace: { user: input.userId || 'owner', project: String(o.project || 'default') },
              timeoutSec: Number(o.timeoutSeconds) || undefined, options: typeof o.options === 'object' && o.options ? o.options : undefined,
            }),
          });
        } catch (e) {
          if (input.signal.aborted) throw new Error('cancelled');
          throw new Error(clean(`could not reach the runner at ${safeUrlText(runnerUrl)}: ${(e as Error).message}`));
        }
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '');
          let msg = ''; try { msg = String(JSON.parse(text).error ?? ''); } catch { msg = text.slice(0, 200); }
          if (res.status === 429) { // the runner is at its limit of runs at once (the runs of other chats count): the hub waits and tries again
            const ra = Number(res.headers.get('retry-after'));
            throw new AgentBusyError(clean(`the runner is busy${msg ? `: ${msg}` : ''}`), Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
          }
          throw new Error(clean(res.status === 401 ? 'the runner refused the token (401): check runnerToken' : `the runner refused the run (${res.status})${msg ? `: ${msg}` : ''}`));
        }
        const dec = new TextDecoder(); let buf = '';
        const handle = function* (line: string): Generator<HubEventBody> {
          if (!line.trim()) return;
          let f: any; try { f = JSON.parse(line); } catch { return; }
          if (f.t === 'start') slot.runId = String(f.runId);
          else if (f.t === 'out') {
            for (const ev of parser.feed(String(f.line))) { anyOutput = true; yield ev; }
            if (parser.fatal) ctl.abort(); // the parser knows this run cannot succeed (for example it only retries a dead gateway): cancel it
          }
          else if (f.t === 'err') { stderr.push(clean(String(f.line)).slice(0, 400)); if (stderr.length > 30) stderr.shift(); }
          else if (f.t === 'exit') exit = { code: f.code ?? null, signal: f.signal ?? null, reason: String(f.reason || 'done') };
        };
        try {
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            buf += dec.decode(chunk, { stream: true });
            let i: number;
            while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); yield* handle(line); }
          }
          if (buf) yield* handle(buf);
        } catch (e) {
          yield* parser.end();
          if (parser.fatal && !input.signal.aborted) throw new Error(clean(parser.error || 'the agent cannot continue'));
          throw input.signal.aborted || ctl.signal.aborted ? new Error('cancelled') : new Error(clean(`the runner connection broke: ${(e as Error).message}`));
        }
        yield* parser.end(); // closes any text or tool call still open, so the record is whole
        if (parser.sessionId) sessions.set(input.threadId, parser.sessionId);
        if (input.signal.aborted || ctl.signal.aborted) throw new Error('cancelled');
        if (!exit) throw new Error('the runner ended the stream without an exit report (it may have been restarted)');
        if (exit.reason === 'timeout') throw new Error('the run took longer than the time limit and was stopped');
        if (exit.reason === 'idle') throw new Error(clean(`${preset} printed nothing for too long and was stopped (is the model gateway reachable from the runner?)`));
        if (exit.reason === 'output-limit') throw new Error('the agent wrote more output than the runner allows and was stopped');
        if (exit.reason === 'cancelled') throw new Error('cancelled');
        if (exit.reason === 'spawn-failed') throw new Error(clean(`the runner could not start ${preset}: ${stderr.at(-1) ?? 'unknown error'}`));
        if (parser.error) throw new Error(clean(parser.error));
        if (exit.code !== 0) throw new Error(clean(`${preset} exited with ${exit.signal ?? `code ${exit.code}`}${stderr.length ? `: ${stderr.slice(-3).join(' | ')}` : ''}`));
        if (!anyOutput) throw new Error(clean(`${preset} finished without saying anything${stderr.length ? `: ${stderr.slice(-3).join(' | ')}` : ''}`));
        if (parser.usage || parser.context) yield { type: 'CUSTOM', name: 'usage', value: { ...parser.usage, ...(parser.context ? { context_tokens: parser.context } : {}) } };
      } finally {
        input.signal.removeEventListener('abort', onAbort);
        active.delete(input.threadId);
      }
    },
    async stop(threadId: string) {
      const a = active.get(threadId);
      if (!a) return;
      if (a.runId) { try { await guardedFetch(`${runnerUrl}/v1/runs/${a.runId}/cancel`, { method: 'POST', headers: headers(), signal: AbortSignal.timeout(4000) }); } catch { /* the abort below closes the connection, which cancels too */ } }
      a.abort.abort();
    },
  };
};
