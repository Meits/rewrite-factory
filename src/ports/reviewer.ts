export interface Counterexample {
  readonly claim: string;
  /** Команда відтворення: виконується контролером у збірці кандидата; код виходу ≠ 0 = відтворено. */
  readonly command: readonly string[];
}

/** Рев'юер у свіжій сесії: бачить вимогу, патч і звіти воріт, без історії автора; лише пропонує контрприклади. */
export interface Reviewer {
  review(input: { readonly sha: string; readonly candidateDir: string; readonly builtDir: string }): Promise<readonly Counterexample[]>;
}
