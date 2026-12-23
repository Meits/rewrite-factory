/** Робоча копія однієї одиниці: виконавець змінює файли в `dir`, контролер знімає diff і комітить. */
export interface Workspace {
  readonly unitId: string;
  readonly dir: string;
  /** Коміт `main`, від якого відгалужена копія; diff і changedFiles рахуються від нього. */
  readonly baseRef: string;
  /** Файли, змінені відносно baseRef (закомічені, у робочому дереві й нові), відсортовані. Залежності з exclude не входять. */
  changedFiles(): Promise<string[]>;
  diff(): Promise<string>;
  /** Комітить усе в копії; без змін повертає поточний HEAD. */
  commit(message: string): Promise<string>;
  /** Коміт-контрольна точка після сесії агента (навіть порожній); дозволяє продовжити гілку після перезапуску. */
  checkpoint?(message: string): Promise<string>;
}

export type RebaseResult = { readonly ok: true; readonly head: string } | { readonly ok: false; readonly conflictFiles: readonly string[] };
export type MergeResult = { readonly ok: true; readonly head: string } | { readonly ok: false; readonly reason: string };

/** Порт: репозиторій цілі з гілкою `main` і по worktree на одиницю. Push не входить у порт навмисно. */
export interface WorkspacePort {
  /** Робить ціль git-репозиторієм із гілкою main і тегом бази; повторний виклик нічого не міняє. */
  init(opts: { readonly tag: string; readonly exclude?: readonly string[] }): Promise<{ readonly mainRef: string }>;
  /** Гілка одиниці вже є = продовжується з неї; `fresh` скидає копію на main (службові копії). */
  open(unitId: string, opts?: { readonly fresh?: boolean }): Promise<Workspace>;
  /** Переносить копію на поточний main; конфлікт скасовується, копія лишається цілою. */
  rebase(ws: Workspace): Promise<RebaseResult>;
  /** Fast-forward main до коміту копії; якщо main пішов далі, відмова. */
  merge(ws: Workspace): Promise<MergeResult>;
  mainRef(): Promise<string>;
  /** true, якщо гілка одиниці вже предок main (злита поза драйвером) або не має змін відносно main. */
  isMerged(unitId: string): Promise<boolean>;
}
