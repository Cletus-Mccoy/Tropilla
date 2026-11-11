// SPDX-License-Identifier: Apache-2.0
import type { ConnectorFactory } from '../core/connector.ts';
import { agentZero } from './agent-zero.ts';
import { claude } from './claude.ts';
import { cli } from './cli.ts';
import { demo } from './demo.ts';
import { hermes } from './hermes.ts';
import { openaiCompat } from './openai-compat.ts';
import { openclaw } from './openclaw-ws.ts';

/**
 * Built-in connector registry. Out-of-tree connectors are loaded by the server from
 * config.plugins (module specifiers exporting `connectors: Record<string, ConnectorFactory>`).
 */
export const builtinConnectors: Record<string, ConnectorFactory> = {
  'openai-compat': openaiCompat,
  hermes,
  'agent-zero': agentZero,
  openclaw,
  claude,
  cli,
  demo,
};
