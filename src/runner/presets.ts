// SPDX-License-Identifier: Apache-2.0
/**
 * What the runner knows about each command-line agent: the command, the argument list (never a shell string), the configuration it needs
 * to talk to an OpenAI-compatible gateway, and the environment it runs with. The flags were checked against the real CLIs on 2026-11-11
 * (Codex 0.167.1, Qwen Code 0.27.2, OpenCode 1.19.5; docs/RUNNER.md, "Verified against").
 *
 * `permissions` (a run option, default "workspace") is the one knob across agents:
 *   readonly   the agent may read the workspace, not change it and not run commands
 *   workspace  it may edit files and run commands; the runner container is the boundary (Codex adds its own workspace-write sandbox)
 *   full       like workspace, and Codex's own sandbox is switched off (some container setups cannot start it)
 */
export type RunParams = {
  prompt: string;
  model: string;
  baseUrl: string;
  /** The gateway key, for the CLIs that read it from a fixed variable name. The runner also scrubs it from everything it relays. */
  apiKey: string;
  /** The CLI's own session id from an earlier run of the same chat, to continue it. */
  sessionId?: string;
  /** The persistent home of this preset for this workspace (config and session store live below it; it is outside the working directory). */
  home: string;
  cwd: string;
  extraOptions: Record<string, unknown>;
};

export type Built = { args: string[]; env: Record<string, string>; files: Record<string, string>; /** Directories to create below the home before the CLI starts (some refuse to start when their home directory is missing). */ dirs?: string[] };
export type Preset = { id: string; label: string; command: string; build(p: RunParams): Built };

export type Permissions = 'readonly' | 'workspace' | 'full';
export function permissionsOf(o: Record<string, unknown>): Permissions {
  const v = o.permissions;
  return v === 'readonly' || v === 'full' ? v : 'workspace';
}

/** A TOML basic string for a value the runner already validated (no quote, backslash or control character can be in it). */
const toml = (s: string) => `"${s}"`;
const SAFE_URL = /^https?:\/\/[^\s"'\\]+$/;
function safeUrl(u: string): string { if (!SAFE_URL.test(u)) throw new Error('baseUrl has characters that are not allowed'); return u; }

const codex: Preset = {
  id: 'codex',
  label: 'Codex CLI',
  command: 'codex',
  build(p) {
    const perms = permissionsOf(p.extraOptions);
    const sandbox = perms === 'readonly' ? 'read-only' : perms === 'full' ? 'danger-full-access' : 'workspace-write';
    const gw = 'model_providers.gw';
    // Codex speaks only the Responses API to a custom provider (wire_api "chat" was removed): the gateway must offer /v1/responses.
    const cfg = [
      `model_provider=${toml('gw')}`, `${gw}.name=${toml('Gateway')}`, `${gw}.base_url=${toml(safeUrl(p.baseUrl))}`,
      `${gw}.env_key=${toml('TROPILLA_MODEL_KEY')}`, `${gw}.wire_api=${toml('responses')}`,
      `${gw}.request_max_retries=1`, `${gw}.stream_max_retries=1`,
      `sandbox_mode=${toml(sandbox)}`, `approval_policy=${toml('never')}`,
    ];
    const args = ['exec', ...(p.sessionId ? ['resume'] : []), '--json', '--skip-git-repo-check', '-m', p.model];
    for (const c of cfg) args.push('-c', c);
    if (p.sessionId) args.push(p.sessionId);
    args.push('--', p.prompt);
    return { args, env: { CODEX_HOME: `${p.home}/.codex` }, files: {}, dirs: ['.codex'] };
  },
};

const qwen: Preset = {
  id: 'qwen-code',
  label: 'Qwen Code',
  command: 'qwen',
  build(p) {
    const perms = permissionsOf(p.extraOptions);
    const mode = perms === 'readonly' ? 'plan' : 'yolo'; // headless "default" would refuse every command and edit; the container is the sandbox
    const args = ['--auth-type', 'openai', '--approval-mode', mode, '--output-format', 'stream-json', '--include-partial-messages', ...(p.sessionId ? ['--resume', p.sessionId] : []), `--prompt=${p.prompt}`];
    return {
      args,
      env: { OPENAI_API_KEY: p.apiKey, OPENAI_BASE_URL: safeUrl(p.baseUrl), OPENAI_MODEL: p.model, QWEN_CODE_SUPPRESS_YOLO_WARNING: '1', QWEN_CODE_DISABLE_UPDATE_CHECK: '1' },
      files: {},
    };
  },
};

const opencode: Preset = {
  id: 'opencode',
  label: 'OpenCode',
  command: 'opencode',
  build(p) {
    const perms = permissionsOf(p.extraOptions);
    const allow = perms === 'readonly' ? 'deny' : 'allow';
    const config = {
      $schema: 'https://opencode.ai/config.json',
      provider: { gw: { npm: '@ai-sdk/openai-compatible', name: 'Gateway', options: { baseURL: safeUrl(p.baseUrl), apiKey: '{env:TROPILLA_MODEL_KEY}' }, models: { [p.model]: { name: p.model, tool_call: true } } } },
      model: `gw/${p.model}`,
      permission: { bash: allow, edit: allow, webfetch: 'deny' },
      autoupdate: false,
      share: 'disabled',
    };
    const args = ['run', '--format', 'json', '-m', `gw/${p.model}`, ...(p.sessionId ? ['-s', p.sessionId] : []), '--', p.prompt];
    return {
      args,
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_AUTOUPDATE: '1',
        XDG_CONFIG_HOME: `${p.home}/.config`, XDG_DATA_HOME: `${p.home}/.local/share`, XDG_CACHE_HOME: `${p.home}/.cache`,
      },
      files: {},
      dirs: ['.config', '.local/share', '.cache'],
    };
  },
};

// Claude Code. Read-only or no tools at all, never a shell: its credential is worth more than a gateway key (it may be a subscription token
// that lasts a year), so the runner also refuses to run it next to the agents that have one (see EXCLUSIVE_PRESETS).
const ANTHROPIC_API = /^https:\/\/api\.anthropic\.com\/?$/;
const claude: Preset = {
  id: 'claude-code',
  label: 'Claude Code',
  command: 'claude',
  build(p) {
    const perms = p.extraOptions.permissions;
    if (perms === 'workspace' || perms === 'full') throw new Error('claude-code runs read-only or without tools: set permissions to "readonly" or "none"');
    const tools = perms === 'none' ? '' : 'Read,Glob,Grep';
    if (!p.apiKey) throw new Error('claude-code needs a credential');
    // An Anthropic API key, or the token printed by `claude setup-token`. The token only ever goes to Anthropic itself.
    const subscription = p.apiKey.startsWith('sk-ant-oat');
    const direct = ANTHROPIC_API.test(p.baseUrl);
    if (subscription && !direct) throw new Error('a setup-token is only sent to https://api.anthropic.com');
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', tools,
      // /proc holds the environment, credential included.
      ...(tools ? ['--allowedTools', tools, '--disallowedTools', 'Read(//proc/**)'] : []),
      '--strict-mcp-config', '--setting-sources', '', '--model', p.model, ...(p.sessionId ? ['--resume', p.sessionId] : []), '--', p.prompt,
    ];
    return {
      args,
      env: {
        ...(subscription ? { CLAUDE_CODE_OAUTH_TOKEN: p.apiKey } : { ANTHROPIC_API_KEY: p.apiKey }),
        ...(direct ? {} : { ANTHROPIC_BASE_URL: safeUrl(p.baseUrl) }),
        DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      files: {},
    };
  },
};

export const PRESETS: Record<string, Preset> = { codex, 'qwen-code': qwen, opencode, 'claude-code': claude };

/** Presets that must have a runner to themselves. They are never part of the default set. */
export const EXCLUSIVE_PRESETS = ['claude-code'];
