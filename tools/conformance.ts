// SPDX-License-Identifier: Apache-2.0
/**
 * Run the connector conformance kit (src/core/conformance.ts) against a connector in a directory:
 *
 *   node tools/conformance.ts <connectors dir> <connector id>
 *
 * The connector is loaded the way the hub loads it (manifest checked, module imported, `create(ctx)` called per scenario). Its scenarios come
 * from `conformance.mjs` in the connector's folder, a module whose default export is a function that returns them:
 *
 *   export default async function ({ canary }) {
 *     const key = canary('key');
 *     return {
 *       canaries: [key],
 *       scenarios: [
 *         { name: 'a normal answer', expect: 'finish', start: async () => { const s = await startMyFakeBackend(); return { options: { baseUrl: s.url, apiKey: key }, stop: () => s.close() }; } },
 *         { name: 'the agent fails and echoes the request', expect: 'fail', start: ... },
 *         { name: 'silent agent, cancelled', expect: 'cancel', cancelAfterEvents: 0, start: ... },
 *       ],
 *     };
 *   }
 *
 * `start` builds the fake backend and returns the agent's `options` (give secrets as the field, or as `<field>Env` with the value in `env`) and
 * `stop`. Without a conformance.mjs only the declaration is checked, and the run says so. Exit code 0 = conforms, 1 = does not, 2 = could not run.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { builtinConnectors } from '../src/connectors/index.ts';
import { loadConnectorDir } from '../src/core/connector-api.ts';
import { canary, formatReport, runConformance, type Report, type Scenario } from '../src/core/conformance.ts';
import type { Connector } from '../src/core/connector.ts';

type ScenarioSpec = { name: string; expect: Scenario['expect']; start: () => Promise<{ options: Record<string, unknown>; env?: Record<string, string>; stop?: () => unknown }>; input?: Scenario['input']; cancelAfterEvents?: number; cancelWithinMs?: number; transcript?: boolean };

export async function conformDirectory(dir: string, id: string): Promise<{ report?: Report; error?: string; declarationOnly?: boolean }> {
  const logs: string[] = [];
  const state = join(process.env.TMPDIR ?? '/tmp', `tropilla-conformance-${process.pid}`);
  const loaded = await loadConnectorDir(dir, { dataDir: state, reserved: Object.keys(builtinConnectors), sink: (_l, line) => logs.push(line) });
  const entry = loaded.loaded.find((l) => l.manifest.id === id);
  if (!entry) return { error: loaded.failures.find((f) => f.id === id)?.error ?? `no connector "${id}" in ${dir}${loaded.failures.length ? ` (${loaded.failures.length} could not load: ${loaded.failures.map((f) => `${f.id ?? f.dir}: ${f.error}`).join('; ')})` : ''}` };
  const factory = loaded.factories[id]!;
  const file = join(entry.dir, 'conformance.mjs');
  if (!existsSync(file)) {
    // Declaration only: build the connector with whatever the schema's defaults give, secrets as canaries.
    const options: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(entry.manifest.config?.properties ?? {})) options[k] = f['x-secret'] ? canary(k) : f.default ?? (f.type === 'number' ? 1 : f.type === 'boolean' ? false : f.type === 'array' ? [] : 'http://127.0.0.1:1');
    let connector: Connector | undefined; let note: string | undefined;
    try { connector = factory({ id: 'conformance', type: id, options }); } catch (e) { note = `the connector could not be created from the schema's defaults (${(e as Error).message}): write a conformance.mjs`; }
    const report = await runConformance({ type: id, capabilities: entry.manifest.capabilities, canaries: [], scenarios: [], ...(connector ? { connectorForCapabilities: connector } : {}) });
    connector?.close?.();
    if (note) report.checks.push({ scenario: '(declaration)', check: 'creates', ok: false, detail: note });
    return { report: { ...report, ok: report.checks.every((c) => c.ok) }, declarationOnly: true };
  }
  const mod = await import(pathToFileURL(file).href);
  const spec = await (mod.default as (k: { canary: typeof canary }) => Promise<{ canaries: string[]; scenarios: ScenarioSpec[] }>)({ canary });
  const scenarios: Scenario[] = spec.scenarios.map((s) => ({
    name: s.name, expect: s.expect, ...(s.input ? { input: s.input } : {}), ...(s.cancelAfterEvents !== undefined ? { cancelAfterEvents: s.cancelAfterEvents } : {}), ...(s.cancelWithinMs ? { cancelWithinMs: s.cancelWithinMs } : {}), ...(s.transcript ? { transcript: true } : {}),
    setup: async () => {
      const b = await s.start();
      const saved: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(b.env ?? {})) { saved[k] = process.env[k]; process.env[k] = v; }
      const connector = factory({ id: 'conformance', type: id, options: b.options });
      return { connector, teardown: async () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } await b.stop?.(); } };
    },
  }));
  const report = await runConformance({ type: id, capabilities: entry.manifest.capabilities, canaries: spec.canaries, scenarios, logs: () => logs, scanDirs: [state] });
  return { report };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir, id] = process.argv.slice(2);
  if (!dir || !id) { console.error('usage: node tools/conformance.ts <connectors dir> <connector id>'); process.exit(2); }
  const r = await conformDirectory(dir, id);
  if (!r.report) { console.error(r.error); process.exit(2); }
  console.log(formatReport(r.report, true));
  if (r.declarationOnly) console.log('only the declaration was checked: add conformance.mjs to the connector folder to run scenarios (see tools/conformance.ts)');
  process.exit(r.report.ok ? 0 : 1);
}
