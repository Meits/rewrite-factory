export interface LoginCredentials {
  readonly email: string;
  readonly password: string;
}

export interface LoginErrorBody {
  readonly error?: string;
  readonly errors?: Readonly<Record<string, string>>;
}

export type LoginResult =
  | { readonly kind: 'signed-in' }
  | { readonly kind: 'failed'; readonly message: string };

/** Все, що шаблон показує окрім значень полів. */
export interface LoginView {
  readonly error: string;
  readonly pending: boolean;
}
