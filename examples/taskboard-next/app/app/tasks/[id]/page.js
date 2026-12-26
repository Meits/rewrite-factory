import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireUser } from '@/lib/auth.js';
import { formatDate, PRIORITY_LABELS, STATUS_LABELS } from '@/lib/labels.js';
import { findTask, parseId } from '@/lib/tasks.js';

export default async function TaskPage({ params }) {
  await requireUser();
  const id = parseId((await params).id);
  const task = id && (await findTask(id));
  if (!task) notFound();

  return (
    <>
      <div className="toolbar">
        <h1>{task.title}</h1>
        <Link className="button" href={`/app/tasks/${task.id}/edit`} prefetch={false}>Редагувати</Link>
      </div>
      <dl className="card">
        <dt>Опис</dt>
        <dd className="description">{task.description || '—'}</dd>
        <dt>Пріоритет</dt>
        <dd>{PRIORITY_LABELS[task.priority]}</dd>
        <dt>Статус</dt>
        <dd>{STATUS_LABELS[task.status]}</dd>
        <dt>Термін</dt>
        <dd>{formatDate(task.due_date)}</dd>
      </dl>
      <Link href="/app" prefetch={false}>До списку задач</Link>
    </>
  );
}
