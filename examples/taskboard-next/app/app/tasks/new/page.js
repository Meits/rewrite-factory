import { requireUser } from '@/lib/auth.js';
import { TaskForm } from '../TaskForm.js';

export default async function NewTaskPage() {
  await requireUser();
  return (
    <>
      <h1>Нова задача</h1>
      <TaskForm />
    </>
  );
}
