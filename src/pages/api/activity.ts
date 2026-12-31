import { activityUsers, listActivity } from '../../lib/activity';
import { dbRoute } from '../../lib/db-api';

export const prerender = false;

/** ?days=1..180 &user= &limit=1..1000 (hanya admin, lihat lib/access.ts) */
export const GET = dbRoute(({ url }) => {
  const num = (key: string, fallback: number, max: number) => Math.min(max, Math.max(1, Math.floor(Number(url.searchParams.get(key))) || fallback));
  const { rows, more } = listActivity({ since: Date.now() - num('days', 7, 180) * 86_400_000, user: url.searchParams.get('user') ?? '', limit: num('limit', 50, 1000) });
  return { rows, more, users: activityUsers() };
});
