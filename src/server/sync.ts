// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { AgentTranscript, ChatTurn } from '../core/connector.ts';

/**
 * Read-through sync (0.7.6): an agent that keeps its own session can be continued directly in the agent, and the hub then misses
 * those messages. `reconcile` compares the hub's transcript with the agent's and says which of the agent's turns are missing here.
 * The match is by order and content, never by id: turns are compared ignoring whitespace, an assistant turn also matches when one
 * text is a long prefix of the other (a reply stored while it was still streaming), and the agent's turns are walked in order, so
 * a repeated question is matched to its own place and never duplicated.
 */
export type AgentTurn = AgentTranscript['turns'][number];

const norm = (s: string) => s.replace(/\s+/g, '');
export const turnHash = (t: { role: string; text: string }) => createHash('sha1').update(`${t.role}:${norm(t.text)}`).digest('hex').slice(0, 16);

function same(a: { role: string; text: string }, b: { role: string; text: string }): boolean {
  if (a.role !== b.role) return false;
  const x = norm(a.text), y = norm(b.text);
  if (x === y) return true;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  return a.role === 'assistant' && s.length >= 40 && l.startsWith(s);
}

export type Reconciled = {
  /** in-sync: nothing to do. imported: the agent has turns after the hub's last one. gone: none of the hub's turns exist in the agent. */
  status: 'in-sync' | 'missing' | 'gone';
  /** The agent's turns after the last one the hub has, minus those the user undid; these are what gets added. */
  missing: AgentTurn[];
  /** Hub turns the agent does not have (the agent's session was reset in the middle, or is shorter). */
  hubOnly: number;
};

export function reconcile(hub: ChatTurn[], agent: AgentTranscript, ignored: Set<string> = new Set()): Reconciled {
  if (!hub.length) return { status: agent.turns.length ? 'missing' : 'in-sync', missing: [], hubOnly: 0 }; // a chat with no history is not synced into
  if (!agent.exists) return { status: 'gone', missing: [], hubOnly: hub.length };
  let p = 0, last = -1, matched = 0;
  for (const h of hub) {
    let q = p;
    while (q < agent.turns.length && !same(h, agent.turns[q]!)) q++;
    if (q < agent.turns.length) { matched++; last = q; p = q + 1; }
  }
  if (!matched) return { status: 'gone', missing: [], hubOnly: hub.length };
  const missing = agent.turns.slice(last + 1).filter((t) => !ignored.has(turnHash(t)));
  return { status: missing.length ? 'missing' : 'in-sync', missing, hubOnly: hub.length - matched };
}
