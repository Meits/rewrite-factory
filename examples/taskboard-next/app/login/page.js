'use client';

import { useState } from 'react';

export default function LoginPage() {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError('');
    setPending(true);
    const body = Object.fromEntries(new FormData(event.currentTarget));
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (response?.ok) {
      window.location.assign('/app');
      return;
    }
    const data = await response?.json().catch(() => null);
    setError(data?.error ?? Object.values(data?.errors ?? {})[0] ?? 'Не вдалося увійти');
    setPending(false);
  }

  return (
    <main className="login">
      <h1>Taskboard</h1>
      <form className="card" method="post" onSubmit={submit}>
        <label htmlFor="email">Електронна пошта</label>
        <input id="email" name="email" type="email" autoComplete="username" />
        <label htmlFor="password">Пароль</label>
        <input id="password" name="password" type="password" autoComplete="current-password" />
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" className="button" disabled={pending}>Увійти</button>
      </form>
    </main>
  );
}
