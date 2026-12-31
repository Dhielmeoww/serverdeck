import { dockerRoute } from '../../lib/docker-api';
import { serverLogins } from '../../lib/server-logins';

export const prerender = false;

/** ?days=1..90 &filter=all|bad|ok|sudo — log SSH dan sudo server yang sedang dibuka. */
export const GET = dockerRoute((sessionId, { url }) => {
  const days = Math.min(90, Math.max(1, Math.floor(Number(url.searchParams.get('days'))) || 7));
  return serverLogins(sessionId, days, url.searchParams.get('filter') ?? 'all');
});
