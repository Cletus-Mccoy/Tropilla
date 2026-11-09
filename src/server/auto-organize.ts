import type { Manager } from '../core/manager.ts';
import type { Store } from './store.ts';

export type AutoSettings = { enabled: boolean; /** 0.5 to 1 */ threshold: number };

export type AutoOptions = {
  /** How often to look for settled chats. */
  tickMs?: number;
  /** A chat must be quiet this long before it is looked at. */
  settleMs?: number;
  /** Pause between two model calls; default derives from the manager's rate limit, capped at `maxPerMin`. */
  gapMs?: number;
  maxPerMin?: number;
  /** Base of the exponential back-off after a failed call. */
  backoffBaseMs?: number;
  now?: () => number;
};

type Deps = {
  manager: () => Manager | undefined;
  settings: () => AutoSettings;
  ratePerMin: () => number | undefined;
  /** Something else is using the management LLM (an Organize job): wait, so there is one call at a time. */
  busy: () => boolean;
  /** A run is going on in this chat right now. */
  isRunning: (threadId: string) => boolean;
};

/**
 * Optional background sorting (docs/MANAGEMENT-LLM.md). It looks at chats that have no project, that nobody (user or this worker)
 * has decided for, that are not dismissed, that have at least one assistant reply and have been quiet for a few minutes, and asks
 * the manager for a project. Only an existing project with a confidence at or above the threshold is applied; everything else is
 * left for the Organize modal. It never creates projects, never touches a chat that has a project, one call at a time, at a
 * gentle pace, and a failing endpoint backs off instead of being retried hot.
 */
export class AutoOrganizer {
  readonly stats = { moved: 0, failed: 0, checked: 0 };
  backoffUntil = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private first: ReturnType<typeof setTimeout> | undefined;
  private ac: AbortController | undefined;
  private working = false;
  private fails = 0;
  private threadFails = new Map<string, number>();

  private store: Store;
  private deps: Deps;
  private opts: AutoOptions;

  constructor(store: Store, deps: Deps, opts: AutoOptions = {}) {
    this.store = store;
    this.deps = deps;
    this.opts = opts;
  }

  /** A model call or a pause is in progress (the Organize modal waits for it). */
  get busy(): boolean { return this.working; }

  private now() { return (this.opts.now ?? Date.now)(); }
  private on() { return this.deps.settings().enabled && !!this.deps.manager(); }

  /** Call after every settings change: start the timer when automatic sorting is on, stop it and abort the call in flight when off. */
  sync(): void {
    if (this.on()) {
      if (!this.timer) {
        this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 60_000);
        this.timer.unref?.();
        this.first = setTimeout(() => void this.tick(), 200); // the backlog on start, without waiting for the first interval
        this.first.unref?.();
      }
    } else this.stop();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = this.first = undefined;
    this.ac?.abort();
  }

  private gap(): number {
    if (this.opts.gapMs !== undefined) return this.opts.gapMs;
    const rate = Math.max(1, Math.min(this.opts.maxPerMin ?? 10, this.deps.ratePerMin() ?? 30));
    return Math.round(60_000 / rate);
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (!ms || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const h = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => { clearTimeout(h); resolve(); }, { once: true });
    });
  }

  /** One pass over the settled chats. Exposed for tests; the timer calls it. */
  async tick(): Promise<void> {
    if (this.working || this.now() < this.backoffUntil || !this.on() || this.deps.busy()) return;
    this.working = true;
    const ac = (this.ac = new AbortController());
    const settleMs = this.opts.settleMs ?? 5 * 60_000;
    try {
      for (;;) {
        const batch = this.store.autoCandidates(this.now() - settleMs, 10).filter((t) => !this.deps.isRunning(t.id));
        if (!batch.length) break;
        for (const t of batch) {
          if (ac.signal.aborted || !this.on() || this.deps.busy()) return;
          const manager = this.deps.manager()!;
          const projects = this.store.listProjects().map((p) => ({ id: p.id, name: p.name }));
          if (!projects.length) return; // it never creates projects: nothing to do until there are some
          try {
            const s = await manager.suggestProject({ title: t.title, turns: this.store.history(t.id).slice(0, 4), projects }, { signal: ac.signal });
            if (ac.signal.aborted || !this.on()) return; // switched off while the call was in flight: drop the answer
            this.fails = 0;
            this.stats.checked++;
            const now = this.store.getThread(t.id);
            if (!now || now.lastSeq !== t.lastSeq || this.deps.isRunning(t.id)) continue; // the chat moved on meanwhile: ask again when it settles
            this.store.markAutoChecked(t.id, t.lastSeq);
            const { threshold } = this.deps.settings();
            if (s.projectId && s.confidence >= threshold && this.store.autoMove(t.id, s.projectId, s.confidence, s.reason)) this.stats.moved++;
          } catch {
            if (ac.signal.aborted) return;
            this.stats.failed++;
            this.fails++;
            const n = (this.threadFails.get(t.id) ?? 0) + 1;
            this.threadFails.set(t.id, n);
            if (n >= 3) this.store.markAutoChecked(t.id, t.lastSeq); // give up on this state of the chat; it is asked again when it changes
            this.backoffUntil = this.now() + Math.min(15 * 60_000, (this.opts.backoffBaseMs ?? 30_000) * 2 ** (this.fails - 1));
            return; // stop the pass: no hot retry
          }
          await this.sleep(this.gap(), ac.signal);
        }
      }
    } finally {
      this.working = false;
      if (this.ac === ac) this.ac = undefined;
    }
  }
}
