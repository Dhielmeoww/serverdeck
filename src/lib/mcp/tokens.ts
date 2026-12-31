/** Token akses MCP dan catatan pemanggilannya. Token asli hanya terlihat sekali, saat dibuat. */
import { createHash, randomBytes } from 'node:crypto';
import { getDb, listConnections, newId } from '../db';

/** Setiap tingkat mencakup tingkat sebelumnya. */
export const SCOPES = ['read', 'manage', 'full'] as const;
export type Scope = (typeof SCOPES)[number];

export interface McpToken {
  id: string;
  name: string;
  scope: Scope;
  /** ID koneksi tersimpan yang boleh dipakai. */
  connections: string[];
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
}

const LOG_LIMIT = 2000;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const fail = (message: string) => Object.assign(new Error(message), { status: 400 });

const toToken = (r: any): McpToken => ({
  id: r.id, name: r.name, scope: r.scope, connections: JSON.parse(r.connections),
  expiresAt: r.expires_at, lastUsedAt: r.last_used_at, createdAt: r.created_at,
});

export const listTokens = () => (getDb().prepare('SELECT * FROM mcp_tokens ORDER BY created_at DESC').all() as any[]).map(toToken);

export function createToken(input: any, createdBy: string): string {
  const name = String(input?.name ?? '').trim().slice(0, 60);
  if (!name) throw fail('Nama token wajib diisi.');
  const scope = SCOPES.find((s) => s === input?.scope);
  if (!scope) throw fail('Tingkat akses tidak dikenal.');
  const known = new Set(listConnections().filter((c) => c.hasSecret).map((c) => c.id));
  const connections = [...new Set((Array.isArray(input?.connections) ? input.connections : []).map(String))].filter((id) => known.has(id as string));
  if (!connections.length) throw fail('Pilih minimal satu server.');
  const days = Number(input?.days) || 0;
  if (days < 0 || days > 3650) throw fail('Masa berlaku tidak valid.');

  const token = `sdmcp_${randomBytes(32).toString('base64url')}`;
  const now = Date.now();
  getDb().prepare('INSERT INTO mcp_tokens (id, name, token_hash, scope, connections, expires_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(newId(), name, hash(token), scope, JSON.stringify(connections), days ? now + days * 86_400_000 : null, now, createdBy);
  return token;
}

export const deleteToken = (id: string) => void getDb().prepare('DELETE FROM mcp_tokens WHERE id = ?').run(id);

/** Token tidak boleh hidup lebih lama daripada hak admin pembuatnya. */
export const deleteTokensOf = (userId: string) => void getDb().prepare('DELETE FROM mcp_tokens WHERE created_by = ?').run(userId);

export function findToken(token: string): McpToken | null {
  if (!token.startsWith('sdmcp_')) return null;
  const row = getDb().prepare('SELECT * FROM mcp_tokens WHERE token_hash = ?').get(hash(token));
  if (!row) return null;
  const found = toToken(row);
  if (found.expiresAt && found.expiresAt < Date.now()) return null;
  getDb().prepare('UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), found.id);
  return found;
}

export function writeLog(entry: { token: string; tool: string; server: string; detail: string; error: string | null }) {
  const db = getDb();
  const { lastInsertRowid } = db.prepare('INSERT INTO mcp_log (at, token_name, tool, server, detail, error) VALUES (?, ?, ?, ?, ?, ?)')
    .run(Date.now(), entry.token, entry.tool, entry.server, entry.detail.slice(0, 500), entry.error?.slice(0, 300) ?? null);
  db.prepare('DELETE FROM mcp_log WHERE id <= ?').run(Number(lastInsertRowid) - LOG_LIMIT);
}

export const recentLog = (limit = 50) =>
  getDb().prepare('SELECT id, at, token_name AS token, tool, server, detail, error FROM mcp_log ORDER BY id DESC LIMIT ?').all(limit) as
    { id: number; at: number; token: string; tool: string; server: string; detail: string; error: string | null }[];
