/** Catatan login, percobaan masuk, dan perubahan keamanan. */
import type { APIContext } from 'astro';
import { clientIp } from './client-ip';
import { storageMode } from './config';
import { getDb } from './db';

export type EventKind =
  | 'login_ok' | 'login_failed' | 'code_failed' | 'login_blocked' | 'logout'
  | 'ssh_ok' | 'ssh_failed' | 'host_key_changed' | 'mcp_denied' | 'probe'
  | 'twofa_on' | 'twofa_off' | 'logout_all' | 'policy_changed' | 'token_created' | 'user_changed' | 'password_changed';

/** Datang dari orang yang belum login. */
const ATTACK: EventKind[] = ['login_failed', 'code_failed', 'login_blocked', 'mcp_denied', 'probe'];
const FILTERS: Record<string, EventKind[]> = {
  bad: [...ATTACK, 'ssh_failed', 'host_key_changed'],
  ok: ['login_ok', 'logout', 'ssh_ok'],
  change: ['twofa_on', 'twofa_off', 'logout_all', 'policy_changed', 'token_created', 'user_changed', 'password_changed'],
};
const list = (kinds: EventKind[]) => kinds.map((k) => `'${k}'`).join(',');

const DAY = 86_400_000;
export const KEEP_DAYS = 90;
const MAX_ROWS = 20_000;
// Kejadian yang sama dari IP yang sama dalam 10 menit menjadi satu baris dengan jumlahnya,
// supaya serangan ribuan percobaan tidak memenuhi disk.
const MERGE_MS = 10 * 60_000;
const FLUSH_MS = 1000;

const buffered = new Map<number, { add: number; at: number }>();
const recent = new Map<string, { id: number; start: number }>();
let timer: NodeJS.Timeout | null = null;
let prunedAt = 0;

function flush() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!buffered.size) return;
  const update = getDb().prepare('UPDATE security_events SET count = count + ?, last_at = ? WHERE id = ?');
  for (const [id, b] of buffered) update.run(b.add, b.at, id);
  buffered.clear();
}

function prune(now: number) {
  if (now - prunedAt < 3600_000) return;
  prunedAt = now;
  for (const [key, r] of recent) if (now - r.start > MERGE_MS) recent.delete(key);
  getDb().prepare('DELETE FROM security_events WHERE last_at < ? OR id <= (SELECT MAX(id) FROM security_events) - ?').run(now - KEEP_DAYS * DAY, MAX_ROWS);
}

const tidy = (s: string | null | undefined, max: number) => (s ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, max);

/** Gagal mencatat tidak boleh menggagalkan login. */
export function record(context: Pick<APIContext, 'clientAddress' | 'request'>, kind: EventKind, info: { username?: string; detail?: string } = {}) {
  const ip = clientIp(context);
  try {
    const now = Date.now();
    const username = tidy(info.username, 64);
    const detail = tidy(info.detail, 160);
    const agent = tidy(context.request.headers.get('user-agent'), 200);
    // Satu IP yang menebak banyak username atau alamat tetap satu baris.
    const key = ['login_blocked', 'probe', 'mcp_denied'].includes(kind) ? `${kind}|${ip}` : `${kind}|${ip}|${username}|${detail}`;
    const mergeable = FILTERS.bad.includes(kind);
    const last = recent.get(key);
    const merge = mergeable && last && now - last.start < MERGE_MS;
    // Untuk docker logs dan fail2ban. Username tidak ikut: orang kadang salah mengetik password di sana.
    if (!merge || kind === 'login_failed' || kind === 'code_failed') console.log(`[security] ${kind} ip=${ip}`);
    if (storageMode() !== 'database') return;
    if (merge) {
      buffered.set(last.id, { add: (buffered.get(last.id)?.add ?? 0) + 1, at: now });
      timer ??= setTimeout(() => {
        try {
          flush();
        } catch (err: any) {
          console.error('[security] log tidak bisa ditulis:', err?.message);
        }
      }, FLUSH_MS);
      timer.unref?.();
      return;
    }
    const { lastInsertRowid } = getDb().prepare('INSERT INTO security_events (kind, ip, username, detail, agent, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(kind, ip, username, detail, agent, now, now);
    if (mergeable) recent.set(key, { id: Number(lastInsertRowid), start: now });
    prune(now);
  } catch (err: any) {
    console.error('[security] log tidak bisa ditulis:', err?.message);
  }
}

export interface EventRow { id: number; kind: EventKind; ip: string; username: string; detail: string; agent: string; first_at: number; last_at: number; count: number }

export function listEvents(since: number, filter: string, limit: number) {
  flush();
  const kinds = FILTERS[filter];
  const rows = getDb().prepare(`SELECT * FROM security_events WHERE last_at >= ? ${kinds ? `AND kind IN (${list(kinds)})` : ''} ORDER BY last_at DESC, id DESC LIMIT ?`)
    .all(since, limit + 1) as unknown as EventRow[];
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

/** Alamat yang mencoba masuk, terbanyak lebih dulu. */
export function attackers(since: number, limit = 8) {
  flush();
  return getDb().prepare(`SELECT ip, SUM(count) AS attempts, MAX(last_at) AS lastAt, GROUP_CONCAT(DISTINCT kind) AS kinds
    FROM security_events WHERE last_at >= ? AND kind IN (${list(ATTACK)}) GROUP BY ip ORDER BY attempts DESC, lastAt DESC LIMIT ?`)
    .all(since, limit) as { ip: string; attempts: number; lastAt: number; kinds: string }[];
}

export function totals(since: number) {
  flush();
  const sum = (kinds: EventKind[]) => `COALESCE(SUM(CASE WHEN kind IN (${list(kinds)}) THEN count END), 0)`;
  return getDb().prepare(`SELECT ${sum(['login_ok'])} AS ok, ${sum(['login_failed', 'code_failed'])} AS failed, ${sum(['login_blocked'])} AS blocked, ${sum(['probe', 'mcp_denied'])} AS probes,
    COUNT(DISTINCT CASE WHEN kind IN (${list(ATTACK)}) THEN ip END) AS sources FROM security_events WHERE last_at >= ?`)
    .get(since) as { ok: number; failed: number; blocked: number; probes: number; sources: number };
}
