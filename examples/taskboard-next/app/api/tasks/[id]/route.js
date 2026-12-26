import { invalid, notFound, readBody, withUser } from '@/lib/api.js';
import { findTask, parseId, updateTask } from '@/lib/tasks.js';
import { validateTask } from '@/lib/validation.js';

export const GET = withUser(async (request, { params }) => {
  const id = parseId((await params).id);
  const task = id && (await findTask(id));
  return task ? Response.json({ task }) : notFound();
});

export const PATCH = withUser(async (request, { params }) => {
  const id = parseId((await params).id);
  if (!id || !(await findTask(id))) return notFound();
  const { data, errors } = validateTask(await readBody(request), { partial: true });
  if (errors) return invalid(errors);
  return Response.json({ task: await updateTask(id, data) });
});
