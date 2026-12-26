import Link from 'next/link';
import { requireUser } from '@/lib/auth.js';
import { LogoutButton } from './LogoutButton.js';

export default async function AppLayout({ children }) {
  const user = await requireUser();
  return (
    <>
      <header className="header">
        <span className="brand">Taskboard</span>
        <nav>
          <Link href="/app" prefetch={false}>Задачі</Link>
        </nav>
        <span className="user">{user.name}</span>
        <LogoutButton />
      </header>
      <main className="content">{children}</main>
    </>
  );
}
