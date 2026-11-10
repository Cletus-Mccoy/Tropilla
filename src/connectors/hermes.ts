// SPDX-License-Identifier: Apache-2.0
import type { AgentConfig, ConnectorFactory } from '../core/connector.ts';
import type { HubEventBody } from '../core/events.ts';
import { makeOpenaiCompat, type NamedEventHandler } from './openai-compat.ts';

/**
 * Hermes Agent API server (:8642). Same OpenAI-compatible stream, plus a named SSE event
 * `hermes.tool.progress` ({tool, label?, toolCallId, status: running|completed}) seen in a
 * real capture (fixtures/hermes-tool-progress.jsonl). Reasoning arrives as reasoning_content.
 *
 * options: baseUrl (http://host:8642/v1), model ("hermes-agent"), apiKey | apiKeyEnv
 */
export const hermesProgress: NamedEventHandler = (msg) => {
  if (msg.event !== 'hermes.tool.progress') return undefined;
  let p: { tool?: string; label?: string; toolCallId?: string; status?: string };
  try {
    p = JSON.parse(msg.data);
  } catch {
    return undefined;
  }
  if (!p.toolCallId) return undefined;
  const out: HubEventBody[] = [];
  if (p.status === 'running') {
    out.push({ type: 'TOOL_CALL_START', toolCallId: p.toolCallId, name: p.tool ?? 'tool' });
    if (p.label) out.push({ type: 'TOOL_CALL_ARGS', toolCallId: p.toolCallId, delta: p.label });
  } else if (p.status === 'completed') {
    out.push({ type: 'TOOL_CALL_END', toolCallId: p.toolCallId });
  } else {
    return undefined;
  }
  return out;
};

export const hermes: ConnectorFactory = (agent: AgentConfig) => makeOpenaiCompat(agent, hermesProgress);
