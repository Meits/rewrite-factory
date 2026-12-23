import { login } from '@/lib/auth.js';
export async function POST(req) { return login(req); }
export async function GET() { return new Response('ok'); }
