import type { ConnectorFactory } from '../core/connector.ts';
import { agentZero } from './agent-zero.ts';
import { hermes } from './hermes.ts';
import { openaiCompat } from './openai-compat.ts';

/**
 * Built-in connector registry. Out-of-tree connectors are loaded by the server from
 * config.plugins (module specifiers exporting `connectors: Record<string, ConnectorFactory>`).
 */
export const builtinConnectors: Record<string, ConnectorFactory> = {
  'openai-compat': openaiCompat,
  hermes,
  'agent-zero': agentZero,
};
