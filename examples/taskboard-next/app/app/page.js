import Link from 'next/link';
import { requireUser } from '@/lib/auth.js';
import { formatDate, PRIORITY_LABELS, STATUS_LABELS } from '@/lib/labels.js';
import { listTasks } from '@/lib/tasks.js';

export default async function TasksPage() {
  await requireUser();
  const tasks = await listTasks();

  return (
    <>
      <div className="toolbar">
        <h1>Задачі</h1>
        <Link className="button" href="/app/tasks/new" prefetch={false}>Нова задача</Link>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Назва</th>
              <th>Пріоритет</th>
              <th>Термін</th>
              <th>Статус</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.id}>
                <td><Link href={`/app/tasks/${task.id}`} prefetch={false}>{task.title}</Link></td>
                <td>{PRIORITY_LABELS[task.priority]}</td>
                <td>{formatDate(task.due_date)}</td>
                <td>{STATUS_LABELS[task.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
