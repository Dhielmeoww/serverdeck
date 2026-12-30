/** Penyimpanan monitoring di SQLite (mode database). */
import { decrypt, encrypt } from '../crypto';
import { getDb, newId } from '../db';
import type { ChannelConfig, ChannelType, DiscordConfig, TelegramConfig } from './notify';
import type { Snapshot } from './probe';
import { normalizeConfig, type MonitorConfig, type RuleId } from './rules';

export const RETENTION_MS = 7 * 24 * 3600_000;
const INCIDENT_RETENTION_MS = 90 * 24 * 3600_000;

export interface TargetRow {
  id: string;
  label: string;
  enabled: boolean;
  config: MonitorConfig;
  baseline: Record<string, number>;
  snapshot: Snapshot | null;
}

const toTarget = (r: any): TargetRow => ({
  id: r.connection_id,
  label: r.name ? `${r.name} (${r.host})` : `${r.username}@${r.host}`,
  enabled: Boolean(r.enabled),
  config: normalizeConfig(JSON.parse(r.config)),
  baseline: JSON.parse(r.baseline),
  snapshot: r.snapshot ? JSON.parse(r.snapshot) : null,
});

const TARGET_SQL = 'SELECT t.*, c.name, c.host, c.username FROM monitor_targets t JOIN connections c ON c.id = t.connection_id';

export const listTargets = () => (getDb().prepare(`${TARGET_SQL} ORDER BY t.created_at`).all() as any[]).map(toTarget);

export function getTarget(id: string): TargetRow | null {
  const row = getDb().prepare(`${TARGET_SQL} WHERE t.connection_id = ?`).get(id);
  return row ? toTarget(row) : null;
}

export function saveTarget(id: string, enabled: boolean, config: MonitorConfig) {
  getDb()
    .prepare(`INSERT INTO monitor_targets (connection_id, enabled, config, created_at) VALUES (?, ?, ?, ?)
              ON CONFLICT(connection_id) DO UPDATE SET enabled = excluded.enabled, config = excluded.config`)
    .run(id, enabled ? 1 : 0, JSON.stringify(config), Date.now());
}

export function removeTarget(id: string) {
  const d = getDb();
  d.prepare('DELETE FROM monitor_targets WHERE connection_id = ?').run(id);
  d.prepare('DELETE FROM monitor_samples WHERE connection_id = ?').run(id);
  d.prepare('DELETE FROM monitor_incidents WHERE connection_id = ?').run(id);
}

export function saveSnapshot(id: string, s: Snapshot, baseline: Record<string, number>) {
  const d = getDb();
  d.prepare('UPDATE monitor_targets SET snapshot = ?, baseline = ? WHERE connection_id = ?').run(JSON.stringify(s), JSON.stringify(baseline), id);
  d.prepare('INSERT OR REPLACE INTO monitor_samples (connection_id, at, cpu, mem, disk, load1) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, s.at, s.cpu, s.mem, Math.max(0, ...s.disks.map((x) => x.percent)), s.load1);
}

export function prune(now = Date.now()) {
  const d = getDb();
  d.prepare('DELETE FROM monitor_samples WHERE at < ?').run(now - RETENTION_MS);
  d.prepare('DELETE FROM monitor_incidents WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(now - INCIDENT_RETENTION_MS);
}

/** Riwayat diringkas menjadi paling banyak `points` titik; nilai puncak dipertahankan. */
export function history(id: string, hours: number, points = 240) {
  const now = Date.now();
  const from = now - hours * 3600_000;
  const bucket = Math.max(60_000, Math.round((now - from) / points));
  const samples = getDb()
    .prepare(`SELECT (at / ?) * ? AS t, MAX(cpu) AS cpu, MAX(mem) AS mem, MAX(disk) AS disk
              FROM monitor_samples WHERE connection_id = ? AND at >= ? GROUP BY 1 ORDER BY 1`)
    .all(bucket, bucket, id, from) as { t: number; cpu: number; mem: number; disk: number }[];
  return { from, to: now, bucket, samples };
}

// ---------- Insiden ----------

export interface Incident {
  id: number;
  rule: RuleId;
  subject: string;
  critical: boolean;
  message: string;
  details: string[];
  log: string | null;
  startedAt: number;
  notifiedAt: number;
  resolvedAt: number | null;
}

const toIncident = (r: any): Incident => ({
  id: r.id, rule: r.rule, subject: r.subject, critical: Boolean(r.critical), message: r.message,
  details: JSON.parse(r.details), log: r.log, startedAt: r.started_at, notifiedAt: r.notified_at, resolvedAt: r.resolved_at,
});

export const openIncidents = (id: string) =>
  (getDb().prepare('SELECT * FROM monitor_incidents WHERE connection_id = ? AND resolved_at IS NULL').all(id) as any[]).map(toIncident);

/** Yang masih berlangsung selalu di atas. */
export const listIncidents = (id: string, limit = 50) =>
  (getDb().prepare('SELECT * FROM monitor_incidents WHERE connection_id = ? ORDER BY resolved_at IS NOT NULL, started_at DESC LIMIT ?').all(id, limit) as any[]).map(toIncident);

export function openIncident(id: string, i: Pick<Incident, 'rule' | 'subject' | 'critical' | 'message' | 'details' | 'log' | 'startedAt'>) {
  getDb()
    .prepare(`INSERT INTO monitor_incidents (connection_id, rule, subject, critical, message, details, log, started_at, notified_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, i.rule, i.subject, i.critical ? 1 : 0, i.message, JSON.stringify(i.details), i.log, i.startedAt, Date.now());
}

export function touchIncident(id: string, rule: string, subject: string, message: string, notifiedAt: number) {
  getDb().prepare('UPDATE monitor_incidents SET message = ?, notified_at = ? WHERE connection_id = ? AND rule = ? AND subject = ? AND resolved_at IS NULL')
    .run(message, notifiedAt, id, rule, subject);
}

export function resolveIncident(id: string, rule: string, subject: string) {
  getDb().prepare('UPDATE monitor_incidents SET resolved_at = ? WHERE connection_id = ? AND rule = ? AND subject = ? AND resolved_at IS NULL')
    .run(Date.now(), id, rule, subject);
}

// ---------- Channel notifikasi ----------

export interface Channel {
  id: string;
  type: ChannelType;
  name: string;
  enabled: boolean;
  config: ChannelConfig;
  lastOkAt: number | null;
  lastError: string | null;
}

const toChannel = (r: any): Channel => ({
  id: r.id, type: r.type, name: r.name, enabled: Boolean(r.enabled),
  config: JSON.parse(decrypt(r.config_enc)), lastOkAt: r.last_ok_at, lastError: r.last_error,
});

export const getChannel = (id: string) => {
  const row = getDb().prepare('SELECT * FROM monitor_channels WHERE id = ?').get(id);
  return row ? toChannel(row) : null;
};

export const activeChannels = () => (getDb().prepare('SELECT * FROM monitor_channels WHERE enabled = 1').all() as any[]).map(toChannel);

/** Untuk browser: token dan URL webhook tidak pernah ikut. */
export function listChannels() {
  return (getDb().prepare('SELECT * FROM monitor_channels ORDER BY created_at').all() as any[]).map((r) => {
    let target = 'Tidak bisa dibuka: SECURITY_SECRET berubah';
    try {
      const c = toChannel(r).config;
      target = r.type === 'telegram' ? `Chat ${(c as TelegramConfig).chatId}` : `Webhook ${(c as DiscordConfig).webhookUrl.split('/').at(-2)}`;
    } catch {
      // ditampilkan sebagai keterangan di atas
    }
    return { id: r.id, type: r.type, name: r.name, enabled: Boolean(r.enabled), target, lastOkAt: r.last_ok_at, lastError: r.last_error };
  });
}

export function addChannel(type: ChannelType, name: string, config: ChannelConfig): string {
  const id = newId();
  getDb().prepare('INSERT INTO monitor_channels (id, type, name, config_enc, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, type, name.trim().slice(0, 80) || (type === 'telegram' ? 'Telegram' : 'Discord'), encrypt(JSON.stringify(config)), Date.now());
  return id;
}

export const setChannelEnabled = (id: string, enabled: boolean) =>
  void getDb().prepare('UPDATE monitor_channels SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);

export const deleteChannel = (id: string) => void getDb().prepare('DELETE FROM monitor_channels WHERE id = ?').run(id);

export function recordDelivery(id: string, error: string | null) {
  if (error) getDb().prepare('UPDATE monitor_channels SET last_error = ? WHERE id = ?').run(error, id);
  else getDb().prepare('UPDATE monitor_channels SET last_ok_at = ?, last_error = NULL WHERE id = ?').run(Date.now(), id);
}
