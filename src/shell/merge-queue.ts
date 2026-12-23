import { serialize } from '../adapters/chain-log.ts';
import type { Workspace, WorkspacePort } from '../ports/workspace.ts';

/** Швидка перевірка main після rebase (G2 і GQ); виконується в робочій копії, яка стане main. */
export type FastCheck = (ws: Workspace) => Promise<{ readonly ok: boolean; readonly evidence: readonly string[] }>;

export type MergeOutcome =
  | { readonly status: 'MERGED'; readonly head: string }
  | { readonly status: 'STALE'; readonly reason: string; readonly conflicts: number }
  | { readonly status: 'CHECK_FAILED'; readonly evidence: readonly string[] }
  | { readonly status: 'BLOCKED'; readonly reason: string };

/** Чотири стани: влито, треба переоцінити, швидка перевірка main впала (одиниця не винна в конфлікті), потрібна людина. */
export class MergeQueue {
  readonly #ws: WorkspacePort; readonly #check: FastCheck; readonly #maxConflicts: number; readonly #key: string;
  readonly #conflicts = new Map<string, number>();
  constructor(ws: WorkspacePort, check: FastCheck, opts: { readonly maxConflicts?: number } = {}) {
    this.#ws = ws; this.#check = check; this.#maxConflicts = opts.maxConflicts ?? 2; this.#key = `merge-queue:${Math.random()}`;
  }

  /** Послідовно для всієї черги: rebase → швидка перевірка → fast-forward. */
  enqueue(ws: Workspace): Promise<MergeOutcome> {
    return serialize(this.#key, () => this.#process(ws));
  }

  async #process(ws: Workspace): Promise<MergeOutcome> {
    const id = ws.unitId;
    if ((this.#conflicts.get(id) ?? 0) >= this.#maxConflicts) return { status: 'BLOCKED', reason: `${this.#conflicts.get(id)} конфліктів поспіль` };
    const rb = await this.#ws.rebase(ws);
    if (!rb.ok) return this.#stale(id, `конфлікт при rebase: ${rb.conflictFiles.join(', ')}`);
    const chk = await this.#check(ws);
    if (!chk.ok) return { status: 'CHECK_FAILED', evidence: chk.evidence };
    const m = await this.#ws.merge(ws);
    if (!m.ok) return this.#stale(id, `fast-forward неможливий: ${m.reason}`);
    this.#conflicts.delete(id);
    return { status: 'MERGED', head: m.head };
  }

  #stale(id: string, reason: string): MergeOutcome {
    const n = (this.#conflicts.get(id) ?? 0) + 1;
    this.#conflicts.set(id, n);
    return n >= this.#maxConflicts ? { status: 'BLOCKED', reason: `${n} конфліктів поспіль: ${reason}` } : { status: 'STALE', reason, conflicts: n };
  }
}
