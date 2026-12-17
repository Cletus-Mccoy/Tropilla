// SPDX-License-Identifier: Apache-2.0
import type { Manager } from '../core/manager.ts';
import type { Store } from './store.ts';
import { isPlaceholderTitle } from './titles.ts';

export type AutoSettings = {
  /** Sort chats into existing projects. */
  enabled: boolean;
  /** 0.5 to 1 */
  threshold: number;
  /** Give chats with a placeholder title a short descriptive one. */
  titles: boolean;
};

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
 * Optional background housekeeping (docs/MANAGEMENT-LLM.md), two tasks on one queue: one call at a time, a gentle pace, one back-off.
 *
 * Sorting: chats with no project that nobody (user or this worker) has decided for, not dismissed, with at least one assistant reply and
 * quiet for a few minutes; an existing project at or above the confidence threshold is applied, anything else is left for the Organize
 * modal. It never creates projects and never touches a chat that has a project.
 *
 * Titles: chats nobody has named (not the user, not this worker) whose title is a placeholder (the first words of the first message,
 * "New chat", a pasted prompt); a short descriptive title is applied and logged. A title the user set is never overwritten.
 */
export class AutoOrganizer {
  readonly stats = { moved: 0, renamed: 0, failed: 0, checked: 0 };
  /** The most recent failure, in words, for the Organize view. */
  lastError = '';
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
  private on() { const s = this.deps.settings(); return (s.enabled || s.titles) && !!this.deps.manager(); }

  /** Call after every settings change: start the timer when a task is on, stop it and abort the call in flight when none is. */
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

  /** A model call failed: count it, back off exponentially, give up on this state of the chat after three tries. */
  private failed(threadId: string, lastSeq: number, mark: (id: string, seq: number) => void, err?: unknown): void {
    this.stats.failed++;
    this.lastError = String((err as Error | undefined)?.message ?? err ?? 'a call failed').slice(0, 200);
    this.fails++;
    const n = (this.threadFails.get(threadId) ?? 0) + 1;
    this.threadFails.set(threadId, n);
    if (n >= 3) mark(threadId, lastSeq);
    this.backoffUntil = this.now() + Math.min(15 * 60_000, (this.opts.backoffBaseMs ?? 30_000) * 2 ** (this.fails - 1));
  }

  /** One pass over the settled chats. Exposed for tests; the timer calls it. */
  async tick(): Promise<void> {
    if (this.working || this.now() < this.backoffUntil || !this.on() || this.deps.busy()) return;
    this.working = true;
    const ac = (this.ac = new AbortController());
    const settleMs = this.opts.settleMs ?? 5 * 60_000;
    try {
      if (this.deps.settings().enabled && !(await this.sortPass(ac, settleMs))) return;
      if (this.deps.settings().titles) await this.titlePass(ac, settleMs);
    } finally {
      this.working = false;
      if (this.ac === ac) this.ac = undefined;
    }
  }

  private stopped(ac: AbortController): boolean { return ac.signal.aborted || !this.on() || this.deps.busy(); }

  /** Returns false when the whole tick should end (switched off, a failure, nothing to sort into). */
  private async sortPass(ac: AbortController, settleMs: number): Promise<boolean> {
    for (;;) {
      const batch = this.store.autoCandidates(this.now() - settleMs, 10).filter((t) => !this.deps.isRunning(t.id));
      if (!batch.length) return true;
      for (const t of batch) {
        if (this.stopped(ac)) return false;
        if (!this.deps.settings().enabled) return true;
        const manager = this.deps.manager()!;
        const projects = this.store.listProjects(t.ownerId).map((p) => ({ id: p.id, name: p.name })); // the chat's own user's projects only (card 52)
        if (!projects.length) return true; // it never creates projects: nothing to do until there are some
        try {
          const s = await manager.suggestProject({ title: t.title, turns: this.store.history(t.id).slice(0, 4), projects }, { signal: ac.signal, threadId: t.id });
          if (ac.signal.aborted || !this.on()) return false; // switched off while the call was in flight: drop the answer
          this.fails = 0;
          this.stats.checked++;
          const now = this.store.getThread(t.id);
          if (!now || now.lastSeq !== t.lastSeq || this.deps.isRunning(t.id)) continue; // the chat moved on meanwhile: ask again when it settles
          this.store.markAutoChecked(t.id, t.lastSeq);
          const { threshold } = this.deps.settings();
          if (s.projectId && s.confidence >= threshold && this.store.autoMove(t.id, s.projectId, s.confidence, s.reason)) this.stats.moved++;
        } catch (err) {
          if (ac.signal.aborted) return false;
          this.failed(t.id, t.lastSeq, (id, seq) => this.store.markAutoChecked(id, seq), err);
          return false; // stop the pass: no hot retry
        }
        await this.sleep(this.gap(), ac.signal);
      }
    }
  }

  private async titlePass(ac: AbortController, settleMs: number): Promise<void> {
    for (;;) {
      const batch = this.store.titleCandidates(this.now() - settleMs, 10).filter((t) => !this.deps.isRunning(t.id));
      if (!batch.length) return;
      for (const t of batch) {
        if (this.stopped(ac) || !this.deps.settings().titles) return;
        const turns = this.store.history(t.id).slice(0, 4);
        if (!isPlaceholderTitle(t.title, turns.find((x) => x.role === 'user')?.text ?? '')) { this.store.markTitleChecked(t.id, t.lastSeq); continue; } // fine as it is: no model call
        const manager = this.deps.manager()!;
        try {
          const s = await manager.suggestTitle({ title: t.title, turns }, { signal: ac.signal, threadId: t.id });
          if (ac.signal.aborted || !this.on() || !this.deps.settings().titles) return;
          this.fails = 0;
          this.stats.checked++;
          const now = this.store.getThread(t.id);
          if (!now || now.lastSeq !== t.lastSeq || this.deps.isRunning(t.id)) continue;
          this.store.markTitleChecked(t.id, t.lastSeq);
          if (s.title && this.store.autoTitle(t.id, s.title)) this.stats.renamed++;
        } catch (err) {
          if (ac.signal.aborted) return;
          this.failed(t.id, t.lastSeq, (id, seq) => this.store.markTitleChecked(id, seq), err);
          return;
        }
        await this.sleep(this.gap(), ac.signal);
      }
    }
  }
}
