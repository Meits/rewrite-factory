import { invalid, readBody, withUser } from '@/lib/api.js';
import { createTask, listTasks } from '@/lib/tasks.js';
import { validateTask } from '@/lib/validation.js';

export const GET = withUser(async () => Response.json({ tasks: await listTasks() }));

export const POST = withUser(async (request) => {
  const { data, errors } = validateTask(await readBody(request));
  if (errors) return invalid(errors);
  return Response.json({ task: await createTask(data) }, { status: 201 });
});
