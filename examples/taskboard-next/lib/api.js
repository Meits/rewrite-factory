import { currentUser } from './auth.js';

export const unauthorized = () => Response.json({ error: 'Потрібен вхід' }, { status: 401 });
export const notFound = () => Response.json({ error: 'Задачу не знайдено' }, { status: 404 });
export const invalid = (errors) => Response.json({ errors }, { status: 422 });

/** Обгортка обробника: 401 без сесії. */
export const withUser = (handler) => async (request, context) => {
  const user = await currentUser();
  return user ? handler(request, context, user) : unauthorized();
};

/** Тіло запиту як обʼєкт; невалідний JSON або не обʼєкт — порожній обʼєкт. */
export async function readBody(request) {
  const body = await request.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}
