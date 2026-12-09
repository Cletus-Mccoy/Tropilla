// SPDX-License-Identifier: Apache-2.0
import type { ConnectorFactory } from '../core/connector.ts';

/**
 * The built-in connectors as loaders: a connector's module is imported the first time an agent that is switched on uses its type, so a
 * hub only loads the code of the agents it runs (docs/AGENT-LIFECYCLE-DESIGN.md). The keys match `builtinConnectors` (./index.ts), the
 * eager registry that tests and tools use; the server imports only this file.
 */
export const builtinLoaders: Record<string, () => Promise<ConnectorFactory>> = {
  'openai-compat': async () => (await import('./openai-compat.ts')).openaiCompat,
  hermes: async () => (await import('./hermes.ts')).hermes,
  'agent-zero': async () => (await import('./agent-zero.ts')).agentZero,
  openclaw: async () => (await import('./openclaw-ws.ts')).openclaw,
  claude: async () => (await import('./claude.ts')).claude,
  cli: async () => (await import('./cli.ts')).cli,
  demo: async () => (await import('./demo.ts')).demo,
};
