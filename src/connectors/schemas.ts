// SPDX-License-Identifier: Apache-2.0
import type { ConfigSchema } from '../core/connector-api.ts';

/**
 * The options each built-in connector reads, in the same schema an out-of-tree connector puts in its `connector.json`. The Settings form is
 * drawn from these (labels, help, enums, which fields are credentials), and the server checks a saved option against them. A field that
 * a connector reads but this does not list (for example the `headers` object of openai-compat) stays editable in config.json only.
 * Keep it in step with the "options:" comment at the top of each connector.
 */
const url = (label: string, help: string) => ({ type: 'string' as const, 'x-label': label, 'x-help': help });

export const BUILTIN_SCHEMAS: Record<string, ConfigSchema> = {
  'openai-compat': {
    type: 'object', required: ['baseUrl'],
    properties: {
      baseUrl: url('Base URL', 'The OpenAI-compatible endpoint including /v1, for example http://host:8000/v1.'),
      model: { type: 'string', 'x-label': 'Model', 'x-help': 'The model name sent with each request. Defaults to the agent id.' },
      chatModels: { type: 'array', 'x-label': 'Models to choose from', 'x-help': 'Optional, comma-separated: model names the endpoint serves. Each chat can then pick one; the model above stays the default.' },
      apiKey: { type: 'string', 'x-secret': true, 'x-label': 'API key', 'x-help': 'Sent as a Bearer token. Stored encrypted when set here.' },
      streamUsage: { type: 'boolean', 'x-label': 'Ask for exact token usage', 'x-help': 'Adds stream_options to the request. Turn it on only if the server accepts it; the usage numbers are then exact instead of estimated.' },
    },
  },
  hermes: {
    type: 'object', required: ['baseUrl'],
    properties: {
      baseUrl: url('Base URL', 'The Hermes API server, for example http://host:8642/v1.'),
      model: { type: 'string', 'x-label': 'Model', 'x-help': 'Usually hermes-agent.' },
      apiKey: { type: 'string', 'x-secret': true, 'x-label': 'API key', 'x-help': 'The API server key. Stored encrypted when set here.' },
      session: { type: 'boolean', 'x-label': 'Hermes keeps its own session', 'x-help': 'On: only the new message is sent and what was typed elsewhere is read back into the chat. Needs the agent set to history: none.' },
      pageSize: { type: 'number', 'x-label': 'Read-back page size', 'x-help': 'Messages per page when reading a session back (1 to 1000).' },
    },
  },
  'agent-zero': {
    type: 'object', required: ['baseUrl', 'username', 'password'],
    properties: {
      baseUrl: url('Base URL', 'Agent Zero web address, for example http://host:50080.'),
      username: { type: 'string', 'x-secret': true, 'x-label': 'Username', 'x-help': 'The web UI login. Stored encrypted when set here.' },
      password: { type: 'string', 'x-secret': true, 'x-label': 'Password', 'x-help': 'The web UI password. Stored encrypted when set here.' },
      pollMs: { type: 'number', 'x-label': 'Poll interval (ms)', 'x-help': 'How often the log is read while a run is open. Default 700.', default: 700 },
      maxSeconds: { type: 'number', 'x-label': 'Longest silence (seconds)', 'x-help': 'A run whose Agent Zero log shows nothing new for this long is ended; a long run that keeps working is not. Default 900.', default: 900 },
      idleSeconds: { type: 'number', 'x-label': 'Idle before closing (seconds)', 'x-help': 'Agent Zero idle this long without a finish marker closes the run. Default 3.', default: 3 },
      notTakenSeconds: { type: 'number', 'x-label': 'Message not taken after (seconds)', 'x-help': 'Agent Zero idle and showing no new message this long means it did not take the message. Default 8.', default: 8 },
    },
  },
  openclaw: {
    type: 'object',
    properties: {
      url: url('Gateway WebSocket', 'ws://host:port of the OpenClaw gateway. Leave empty to use the OpenAI-compatible fallback below (final text only).'),
      baseUrl: url('OpenAI-compatible fallback URL', 'Used only when no gateway WebSocket is set.'),
      model: { type: 'string', 'x-label': 'Model (fallback)', 'x-help': 'The model name for the fallback route.' },
      token: { type: 'string', 'x-secret': true, 'x-label': 'Gateway token', 'x-help': 'The gateway shared token. Stored encrypted when set here.' },
      password: { type: 'string', 'x-secret': true, 'x-label': 'Gateway password', 'x-help': 'Instead of a token. Stored encrypted when set here.' },
      apiKey: { type: 'string', 'x-secret': true, 'x-label': 'API key (fallback)', 'x-help': 'Bearer token for the fallback route.' },
      agentId: { type: 'string', 'x-label': 'OpenClaw agent', 'x-help': 'Which OpenClaw agent answers, for example main.' },
      sessionPrefix: { type: 'string', 'x-label': 'Session prefix', 'x-help': 'Hub chats become sessions named prefix + chat id. Default hub-.', default: 'hub-' },
      maxSeconds: { type: 'number', 'x-label': 'Longest silence (seconds)', 'x-help': 'A run that sends nothing for this long is ended; a long run that keeps working is not. Default 900.', default: 900 },
      finalGraceMs: { type: 'number', 'x-label': 'Wait for the final reply (ms)', 'x-help': 'A run whose lifecycle ended but sent no final chat event is closed with its terminal reply after this long. Default 8000.', default: 8000 },
      heartbeatSeconds: { type: 'number', 'x-label': 'Connection check (seconds)', 'x-help': 'During a run, a connection silent this long is checked and reconnected when it does not answer (a proxy that drops idle WebSockets). 0 turns it off. Default 20.', default: 20 },
      traceFile: { type: 'string', 'x-label': 'Trace file (diagnostics)', 'x-help': 'A file name: every gateway event is written to it in the data directory, redacted but with prompts and output. Leave empty normally; delete the file after use.' },
      caps: { type: 'string', 'x-label': 'Capabilities (diagnostics)', 'x-help': 'Comma-separated, replaces the default tool-events, chat-only-assistant-text. Leave empty normally.' },
      device: { type: 'boolean', 'x-label': 'Send a device identity', 'x-help': 'On by default: the gateway grants read access only to a paired device (openclaw devices approve).', default: true },
      clientId: { type: 'string', 'x-label': 'Client id', 'x-help': 'The identity the gateway checks against its list. Default cli.' },
      clientMode: { type: 'string', 'x-label': 'Client mode', 'x-help': 'Default cli.' },
    },
  },
  claude: {
    type: 'object', required: ['apiKey'],
    properties: {
      apiKey: { type: 'string', 'x-secret': true, 'x-scope': 'user', 'x-label': 'Anthropic API key', 'x-help': 'Your own API key from the Anthropic Console (a Claude subscription login cannot be used here). Stored encrypted when set here; or name an environment variable in config.json with apiKeyEnv.' },
      model: { type: 'string', 'x-label': 'Model', 'x-help': 'The model id, for example claude-sonnet-5-5, claude-opus-5-5 or claude-haiku-5-5 (see the model list in the Anthropic docs).', default: 'claude-sonnet-5-5' },
      chatModels: { type: 'array', 'x-label': 'Models to choose from', 'x-help': 'Optional, comma-separated: model ids a chat can pick from; the model above stays the default.' },
      maxTokens: { type: 'number', 'x-label': 'Longest answer (tokens)', 'x-help': 'The most the model may write in one answer. Default 8192.', default: 8192 },
      system: { type: 'string', 'x-label': 'System prompt', 'x-help': 'Optional instructions sent with every request.' },
      thinkingBudget: { type: 'number', 'x-label': 'Thinking budget (tokens)', 'x-help': '0 turns extended thinking off. Otherwise at least 1024 and below the longest answer; the thinking shows in the Thinking block. Models that no longer take a fixed budget get adaptive thinking instead, with the effort derived from this number.', default: 0 },
      webSearch: { type: 'boolean', 'x-label': 'Allow web search', 'x-help': 'Adds Anthropic\'s web search tool, which Anthropic runs for you (it may cost extra); searches show as tool cards.' },
      webSearchMaxUses: { type: 'number', 'x-label': 'Most searches per answer', 'x-help': 'Default 5.', default: 5 },
      baseUrl: url('Base URL', 'Default https://api.anthropic.com. A gateway that speaks the Messages API (/v1/messages) works too.'),
    },
  },
  cli: {
    type: 'object', required: ['preset', 'model', 'gatewayUrl'],
    properties: {
      runner: { type: 'string', enum: ['managed', 'manual'], 'x-label': 'Runner', 'x-help': 'managed: the hub\'s runner manager starts a runner for this agent alone when it is switched on and removes it when it is switched off (docs/RUNNER.md, "Managed runners"). manual: a runner you start yourself, at the Runner URL below. Empty: managed when the hub has a runner manager and no Runner URL is set.' },
      runnerUrl: url('Runner URL', 'Manual runner only: the Tropilla runner sidecar that starts the agent, for example http://tropilla-runner:8790 (docs/RUNNER.md). The hub starts no process itself.'),
      runnerToken: { type: 'string', 'x-secret': true, 'x-label': 'Runner token', 'x-help': 'Manual runner only: the runner\'s RUNNER_TOKEN. Stored encrypted when set here. A managed runner\'s token is set for you.' },
      preset: { type: 'string', enum: ['codex', 'qwen-code', 'opencode', 'claude-code'], 'x-label': 'Agent', 'x-help': 'Which command-line agent the runner starts.' },
      model: { type: 'string', 'x-label': 'Model', 'x-help': 'A model name your gateway serves, for example chat or free-chat.' },
      chatModels: { type: 'array', 'x-label': 'Models to choose from', 'x-help': 'Optional, comma-separated: model names a chat can pick from; the model above stays the default. The gateway key must be allowed to use each of them.' },
      gatewayUrl: url('Model gateway URL', 'The OpenAI-compatible endpoint the agent talks to, including /v1 (a LiteLLM gateway works). Codex needs it to offer /v1/responses.'),
      apiKey: { type: 'string', 'x-secret': true, 'x-scope': 'user', 'x-label': 'Gateway API key', 'x-help': 'The key for the model gateway, handed to the agent for the run only. Stored encrypted when set here.' },
      project: { type: 'string', 'x-label': 'Workspace folder', 'x-help': 'The folder name (letters, digits, dot, dash, underscore) below your workspace where the agent works. Default "default".', default: 'default' },
      timeoutSeconds: { type: 'number', 'x-label': 'Longest run (seconds)', 'x-help': 'The runner stops a run after this long (it has its own ceiling). Default 900.', default: 900 },
    },
  },
  demo: {
    type: 'object',
    properties: {
      delayMs: { type: 'number', 'x-label': 'Delay between chunks (ms)', 'x-help': 'How fast the canned answers stream. Default 18.', default: 18 },
    },
  },
};

/**
 * What a user can set per chat (a connector's `chatConfig`). The values of these fields come from the agent or its options at runtime
 * (`chatChoices`); a connector type that is not listed has nothing to choose per chat, and its chats show no control.
 */
const chatModel: ConfigSchema = { type: 'object', properties: { model: { type: 'string', 'x-label': 'Model', 'x-help': 'The model that answers in this chat. It can change halfway; the next message uses it.' } } };
export const BUILTIN_CHAT_SCHEMAS: Record<string, ConfigSchema> = {
  'openai-compat': chatModel,
  hermes: chatModel,
  claude: chatModel,
  cli: chatModel,
  'agent-zero': { type: 'object', properties: { preset: { type: 'string', 'x-label': 'Model preset', 'x-help': 'The Agent Zero model preset this chat uses. It can change halfway; the next message uses it.' } } },
};
