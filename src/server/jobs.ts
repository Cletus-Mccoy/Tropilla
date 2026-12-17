// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import type { Manager } from '../core/manager.ts';
import type { Store } from './store.ts';

export type OrganizeResult = {
  threadId: string;
  title: string;
  /** What the model proposes: a project, or null for "no project fits". Never applied by the hub itself. */
  project: { id: string; name: string } | null;
  confidence: number;
  reason: string;
  error?: string;
};

export type Job = {
  id: string;
  type: 'organize';
  status: 'running' | 'done' | 'cancelled';
  total: number;
  done: number;
  failed: number;
  startedAt: number;
  finishedAt?: number;
  /** The most recent failure, in words, so a job that failed is explained and never silent. */
  lastError?: string;
  /** Set when the hub restarted while this job ran and it carried on from where it stopped. */
  resumed?: boolean;
  /** The user who started it (card 52); it only ever looks at that user's chats and projects. A job from before accounts is the owner's. */
  owner?: string;
  results: OrganizeResult[];
};

const KEEP = 5;
const MAX_CHATS = 200;

/**
 * In-memory background jobs for the management LLM. One job runs at a time and works through its chats
 * one call after another with a pause in between (concurrency 1, a per-minute cap), so a long list can
 * neither flood the gateway nor slow the chat path. A job only collects suggestions; the user applies them.
 */
export class Jobs {
  private jobs = new Map<string, Job>();
  private aborts = new Map<string, AbortController>();
  private latestId: string | undefined;
  private latestBy = new Map<string, string>(); // user -> their latest job
  private interrupted: { job: Job; chats: { id: string; title: string }[] }[] = [];
  private store: Store | undefined;

  /** With a store, jobs survive a restart: finished ones stay visible and a running one waits for `resumeInterrupted`. */
  constructor(store?: Store) {
    this.store = store;
    for (const { job, chats } of store?.loadJobs() ?? []) {
      const j = job as Job;
      this.jobs.set(j.id, j);
      this.latestId = j.id;
      this.latestBy.set(this.ownerOf(j), j.id);
      if (j.status === 'running') this.interrupted.push({ job: j, chats });
    }
  }

  private ownerOf(j: Job): string { return j.owner ?? this.store?.ownerId ?? ''; }

  /** A job by id, or `latest`; with `owner`, only a job of that user (another user's job is unknown). */
  get(id: string, owner?: string): Job | undefined {
    const j = this.jobs.get(id === 'latest' ? ((owner === undefined ? this.latestId : this.latestBy.get(owner)) ?? '') : id);
    return j && (owner === undefined || this.ownerOf(j) === owner) ? j : undefined;
  }

  running(): Job | undefined {
    return [...this.jobs.values()].find((j) => j.status === 'running' && !this.interrupted.some((x) => x.job === j));
  }

  /** Start suggesting a project for every chat that has none. The caller has checked that projects exist. */
  startOrganize(store: Store, manager: Manager, ratePerMin = 30, owner = store.ownerId): Job {
    const projects = store.listProjects(owner).map((p) => ({ id: p.id, name: p.name }));
    const chats = store.listThreads(owner).filter((t) => !t.projectId).slice(0, MAX_CHATS).map((t) => ({ id: t.id, title: t.title }));
    const job: Job = { id: randomUUID(), type: 'organize', status: 'running', total: chats.length, done: 0, failed: 0, startedAt: Date.now(), owner, results: [] };
    this.launch(job, chats, projects, store, manager, ratePerMin);
    return job;
  }

  /**
   * After a restart: carry on with the jobs that were running, from the next chat on. Without a working management LLM they are
   * marked cancelled, with the reason, instead of staying "running" forever.
   */
  resumeInterrupted(store: Store, manager: Manager | undefined, ratePerMin = 30): void {
    const todo = this.interrupted; this.interrupted = [];
    for (const { job, chats } of todo) {
      if (!manager) { job.status = 'cancelled'; job.finishedAt = Date.now(); job.lastError = 'the hub restarted and the Wrangler is not set up, so the job was stopped'; store.saveJob(job, chats); continue; }
      job.resumed = true;
      const projects = store.listProjects(job.owner ?? store.ownerId).map((p) => ({ id: p.id, name: p.name }));
      this.launch(job, chats, projects, store, manager, ratePerMin);
    }
  }

  private launch(job: Job, chats: { id: string; title: string }[], projects: { id: string; name: string }[], store: Store, manager: Manager, ratePerMin: number) {
    const ac = new AbortController();
    this.jobs.set(job.id, job);
    this.aborts.set(job.id, ac);
    this.latestId = job.id;
    this.latestBy.set(job.owner ?? store.ownerId, job.id);
    for (const old of [...this.jobs.keys()].slice(0, -KEEP)) this.jobs.delete(old);
    store.saveJob(job, chats);
    const gap = Math.max(0, Math.round(60_000 / Math.max(1, ratePerMin)));
    void this.run(job, chats, projects, store, manager, gap, ac);
  }

  /**
   * Run the chats that failed again, inside the same job: the suggestions already collected stay, only the failed rows are replaced.
   * Returns undefined when the job is running or has nothing failed.
   */
  retryFailed(id: string, store: Store, manager: Manager, ratePerMin = 30): Job | undefined {
    const job = this.get(id);
    if (!job || job.status === 'running' || !job.failed) return undefined;
    const failed = job.results.filter((r) => r.error).map((r) => ({ id: r.threadId, title: r.title }));
    job.results = job.results.filter((r) => !r.error);
    job.done -= failed.length; job.failed = 0; job.status = 'running'; delete job.finishedAt; delete job.lastError;
    const projects = store.listProjects(job.owner ?? store.ownerId).map((p) => ({ id: p.id, name: p.name }));
    this.launch(job, failed, projects, store, manager, ratePerMin);
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.get(id);
    if (job?.status === 'running') this.aborts.get(job.id)?.abort();
    return job;
  }

  private async run(job: Job, chats: { id: string; title: string }[], projects: { id: string; name: string }[], store: Store, manager: Manager, gap: number, ac: AbortController) {
    const answered = new Set(job.results.map((r) => r.threadId));
    const todo = chats.filter((c) => !answered.has(c.id)); // after a restart, the chats already answered are skipped
    for (let i = 0; i < todo.length; i++) {
      const t = todo[i]!;
      if (ac.signal.aborted) break;
      try {
        const s = await manager.suggestProject({ title: t.title, turns: store.history(t.id).slice(0, 4), projects }, { signal: ac.signal, threadId: t.id });
        job.results.push({ threadId: t.id, title: t.title, project: projects.find((p) => p.id === s.projectId) ?? null, confidence: s.confidence, reason: s.reason });
      } catch (err) {
        if (ac.signal.aborted) break;
        job.failed++;
        job.lastError = String((err as Error).message ?? err).slice(0, 200);
        job.results.push({ threadId: t.id, title: t.title, project: null, confidence: 0, reason: '', error: job.lastError });
      }
      job.done++;
      store.saveJob(job, chats);
      if (i < todo.length - 1 && gap) await new Promise<void>((r) => { const h = setTimeout(r, gap); ac.signal.addEventListener('abort', () => { clearTimeout(h); r(); }, { once: true }); });
    }
    job.status = ac.signal.aborted ? 'cancelled' : 'done';
    job.finishedAt = Date.now();
    this.aborts.delete(job.id);
    store.saveJob(job, chats);
  }
}
