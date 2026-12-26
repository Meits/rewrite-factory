import { withUser } from '@/lib/api.js';

export const GET = withUser((request, context, user) => Response.json({ user }));
