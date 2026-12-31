/** Log aktivitas: siapa melakukan apa, di server mana. Isi file, input terminal, dan password tidak dicatat. */
import type { APIContext } from 'astro';
import { clientIp } from './client-ip';
import { storageMode } from './config';
import { getDb } from './db';
import { redact } from './monitor/probe';
import { SSHManager } from './ssh-session';

export const ACTIVITY_DAYS = 180;
const MAX_ROWS = 100_000;
const MAX_BODY = 5 * 1024 * 1024;

/** Membaca rahasia atau isi server juga dicatat. */
const READS = new Set(['/api/files/read', '/api/files/download', '/api/db/backup']);
// Login dan keamanan punya log sendiri.
const SKIP = /^\/api\/(app-auth|auth|security|health)/;
const NOISE = new Set(['input', 'resize', 'close', 'check', 'preview', 'browse', 'tables', 'scan-jump', 'telegram-chats']);
/** Hanya kolom ini yang boleh masuk log. */
const FIELDS = ['path', 'oldPath', 'newPath', 'mode', 'command', 'name', 'username', 'role', 'container', 'image', 'project', 'id'];

export interface Pending { finish(status: number): Promise<void> }

/** Panggil sebelum permintaan diproses; badan permintaan disalin karena hanya bisa dibaca sekali. */
export function watch(context: APIContext): Pending | null {
  const { request, url, locals } = context;
  const path = context.routePattern;
  const reading = READS.has(path);
  if (storageMode() !== 'database' || !path.startsWith('/api/') || SKIP.test(path) || (request.method !== 'POST' && !reading)) return null;
  const size = Number(request.headers.get('content-length'));
  const copy = request.method === 'POST' && request.headers.get('content-type')?.includes('json') && size > 0 && size <= MAX_BODY
    ? request.clone().json().catch(() => null) : null;
  // Sesi dibaca sekarang: aksinya sendiri bisa menutupnya.
  const server = SSHManager.labelOf(request.headers.get('x-ssh-session') ?? url.searchParams.get('sshs') ?? '', locals.loginId ?? '');

  return {
    async finish(status) {
      try {
        const body = (await copy) ?? {};
        if (typeof body.action === 'string' && NOISE.has(body.action)) return;
        const action = [path.slice(5), typeof body.action === 'string' ? body.action : ''].filter(Boolean).join(' ').slice(0, 60);
        const source = body.pipeline && typeof body.pipeline === 'object' ? { name: body.pipeline.name } : body;
        const parts = FIELDS.map((f) => source[f]).filter((v) => typeof v === 'string' || typeof v === 'number').map(String);
        const detail = locals.auditDetail ?? (parts.join(' → ') || url.searchParams.get('path') || '');
        const now = Date.now();
        const { lastInsertRowid } = getDb().prepare('INSERT INTO activity_log (at, username, ip, server, action, detail, ok) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(now, locals.appUser ?? '', clientIp(context), server, action, redact(detail).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, 300), status < 400 ? 1 : 0);
        if (Number(lastInsertRowid) % 200 === 0) {
          getDb().prepare('DELETE FROM activity_log WHERE at < ? OR id <= ?').run(now - ACTIVITY_DAYS * 86_400_000, Number(lastInsertRowid) - MAX_ROWS);
        }
      } catch (err: any) {
        console.error('[activity] tidak bisa dicatat:', err?.message);
      }
    },
  };
}

export function listActivity(filter: { since: number; user: string; limit: number }) {
  const rows = getDb().prepare(`SELECT id, at, username, ip, server, action, detail, ok FROM activity_log WHERE at >= ? ${filter.user ? 'AND username = ?' : ''} ORDER BY id DESC LIMIT ?`)
    .all(...[filter.since, ...(filter.user ? [filter.user] : []), filter.limit + 1]) as { id: number; at: number; username: string; ip: string; server: string; action: string; detail: string; ok: number }[];
  return { rows: rows.slice(0, filter.limit), more: rows.length > filter.limit };
}

export const activityUsers = () => (getDb().prepare("SELECT DISTINCT username FROM activity_log WHERE username <> '' ORDER BY username").all() as { username: string }[]).map((r) => r.username);
