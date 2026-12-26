import { notFound } from 'next/navigation';
import { requireUser } from '@/lib/auth.js';
import { findTask, parseId } from '@/lib/tasks.js';
import { TaskForm } from '../../TaskForm.js';

export default async function EditTaskPage({ params }) {
  await requireUser();
  const id = parseId((await params).id);
  const task = id && (await findTask(id));
  if (!task) notFound();

  const { title, description, status, priority, due_date } = task;
  return (
    <>
      <h1>Редагування задачі</h1>
      <TaskForm task={{ id: task.id, title, description, status, priority, due_date }} />
    </>
  );
}
