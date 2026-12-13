// SPDX-License-Identifier: Apache-2.0
import type { RunInput } from '../core/connector.ts';

/**
 * The per-chat model choice shared by the connectors that send a model name with each request (openai-compat, claude, cli). The agent's
 * `chatModels` option lists the names a chat may pick from; without it there is nothing to choose and the agent's own model is used.
 */
export function modelChoices(options: Record<string, unknown>, fallback: string): string[] {
  const list = Array.isArray(options.chatModels) ? options.chatModels.filter((m): m is string => typeof m === 'string' && !!m.trim()).map((m) => m.trim()) : [];
  return list.length ? [...new Set([...(fallback ? [fallback] : []), ...list])] : [];
}

/** The model for this run. `chosen` is set when the chat's own choice is used; `note` says so when that choice is no longer offered. */
export function modelFor(input: RunInput, options: Record<string, unknown>, fallback: string): { model: string; chosen?: string; note?: string } {
  const want = input.chatOptions?.model;
  if (typeof want !== 'string' || !want) return { model: fallback };
  if (modelChoices(options, fallback).includes(want)) return { model: want, chosen: want };
  return { model: fallback, note: `${want} is no longer offered for this agent: using ${fallback || 'its default model'}` };
}
