import { lockedFor } from '../../lib/app-auth';
import { ipBucket } from '../../lib/client-ip';
import { dbRoute } from '../../lib/db-api';
import { ipInfo } from '../../lib/geoip';
import { attackers, KEEP_DAYS, listEvents, totals } from '../../lib/security-log';

export const prerender = false;

const clamp = (raw: string | null, fallback: number, max: number) => {
  const n = Math.floor(Number(raw));
  return n > 0 ? Math.min(n, max) : fallback;
};

/** ?days=1..90 &filter=all|bad|ok|change &limit=1..1000 */
export const GET = dbRoute(({ url }) => {
  const since = Date.now() - clamp(url.searchParams.get('days'), 7, KEEP_DAYS) * 86_400_000;
  const { rows, more } = listEvents(since, url.searchParams.get('filter') ?? 'all', clamp(url.searchParams.get('limit'), 50, 1000));
  return {
    totals: totals(since),
    attackers: attackers(since).map(({ kinds, ...a }) => ({ ...a, kinds: kinds.split(','), locked: lockedFor(`ip:${ipBucket(a.ip)}`) > 0, ...ipInfo(a.ip) })),
    events: rows.map((r) => ({ id: r.id, kind: r.kind, ip: r.ip, username: r.username, detail: r.detail, agent: r.agent, at: r.last_at, count: r.count, ...ipInfo(r.ip) })),
    more,
  };
});
