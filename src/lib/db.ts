/**
 * Database SQLite untuk STORAGE_MODE=database. Satu file: DATA_DIR/serverdeck.db
 *
 * Kolom berakhiran `_enc` terenkripsi AES-256-GCM (lihat crypto.ts). Password
 * dan private key tidak pernah dikirim kembali ke browser: hanya server yang
 * membukanya saat membuka koneksi SSH.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dataDir, storageMode } from './config';
import { decrypt, encrypt, hasOldKeys, reencrypt } from './crypto';

let db: DatabaseSync | null = null;

export const dbPath = () => join(dataDir(), 'serverdeck.db');

const MIGRATIONS: string[] = [
  `CREATE TABLE connections (
     id              TEXT PRIMARY KEY,
     name            TEXT NOT NULL DEFAULT '',
     host            TEXT NOT NULL,
     port            INTEGER NOT NULL DEFAULT 22,
     username        TEXT NOT NULL,
     auth_type       TEXT NOT NULL CHECK (auth_type IN ('password', 'key')),
     secret_enc      TEXT,
     passphrase_enc  TEXT,
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL,
     last_used_at    INTEGER
   );
   CREATE UNIQUE INDEX connections_target ON connections(host, port, username);

   CREATE TABLE pipelines (
     id              TEXT PRIMARY KEY,
     name            TEXT NOT NULL,
     description     TEXT NOT NULL DEFAULT '',
     steps           TEXT NOT NULL,
     variables_enc   TEXT,
     runs            TEXT NOT NULL DEFAULT '[]',
     created_at      INTEGER NOT NULL,
     updated_at      INTEGER NOT NULL
   );`,

  // Monitoring: server yang dipantau, riwayat metrik, insiden, dan channel notifikasi.
  `CREATE TABLE monitor_targets (
     connection_id   TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
     enabled         INTEGER NOT NULL DEFAULT 1,
     config          TEXT NOT NULL DEFAULT '{}',
     baseline        TEXT NOT NULL DEFAULT '{}',
     snapshot        TEXT,
     created_at      INTEGER NOT NULL
   );

   CREATE TABLE monitor_samples (
     connection_id   TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
     at              INTEGER NOT NULL,
     cpu             REAL NOT NULL,
     mem             REAL NOT NULL,
     disk            REAL NOT NULL,
     load1           REAL NOT NULL,
     PRIMARY KEY (connection_id, at)
   ) WITHOUT ROWID;

   CREATE TABLE monitor_incidents (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     connection_id   TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
     rule            TEXT NOT NULL,
     subject         TEXT NOT NULL DEFAULT '',
     critical        INTEGER NOT NULL,
     message         TEXT NOT NULL,
     details         TEXT NOT NULL DEFAULT '[]',
     log             TEXT,
     started_at      INTEGER NOT NULL,
     notified_at     INTEGER NOT NULL,
     resolved_at     INTEGER
   );
   CREATE UNIQUE INDEX monitor_incidents_open ON monitor_incidents(connection_id, rule, subject) WHERE resolved_at IS NULL;
   CREATE INDEX monitor_incidents_time ON monitor_incidents(connection_id, started_at DESC);

   CREATE TABLE monitor_channels (
     id              TEXT PRIMARY KEY,
     type            TEXT NOT NULL CHECK (type IN ('telegram', 'discord')),
     name            TEXT NOT NULL,
     config_enc      TEXT NOT NULL,
     enabled         INTEGER NOT NULL DEFAULT 1,
     last_ok_at      INTEGER,
     last_error      TEXT,
     created_at      INTEGER NOT NULL
   );`,

  // 3: akses MCP. Token hanya disimpan sebagai hash; log mencatat setiap pemanggilan.
  `CREATE TABLE mcp_tokens (
     id              TEXT PRIMARY KEY,
     name            TEXT NOT NULL,
     token_hash      TEXT NOT NULL UNIQUE,
     scope           TEXT NOT NULL CHECK (scope IN ('read', 'manage', 'full')),
     connections     TEXT NOT NULL,
     expires_at      INTEGER,
     last_used_at    INTEGER,
     created_at      INTEGER NOT NULL
   );

   CREATE TABLE mcp_log (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     at              INTEGER NOT NULL,
     token_name      TEXT NOT NULL,
     tool            TEXT NOT NULL,
     server          TEXT NOT NULL DEFAULT '',
     detail          TEXT NOT NULL DEFAULT '',
     error           TEXT
   );`,

  // 4: kunci host SSH yang dikenal, login web yang dicabut, dan pengaturan keamanan.
  `CREATE TABLE host_keys (
     address         TEXT PRIMARY KEY,
     fingerprint     TEXT NOT NULL,
     created_at      INTEGER NOT NULL
   );

   CREATE TABLE revoked_logins (
     id              TEXT PRIMARY KEY,
     expires_at      INTEGER NOT NULL
   );

   CREATE TABLE settings (
     key             TEXT PRIMARY KEY,
     value           TEXT NOT NULL
   );`,
  // 5: log keamanan
  `CREATE TABLE security_events (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     kind            TEXT NOT NULL,
     ip              TEXT NOT NULL,
     username        TEXT NOT NULL DEFAULT '',
     detail          TEXT NOT NULL DEFAULT '',
     agent           TEXT NOT NULL DEFAULT '',
     first_at        INTEGER NOT NULL,
     last_at         INTEGER NOT NULL,
     count           INTEGER NOT NULL DEFAULT 1
   );
   CREATE INDEX idx_security_events_time ON security_events (last_at DESC);`,
  // 6: banyak akun, izin per server, log aktivitas
  `CREATE TABLE users (
     id              TEXT PRIMARY KEY,
     username        TEXT NOT NULL COLLATE NOCASE UNIQUE,
     password_hash   TEXT NOT NULL,
     role            TEXT NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
     all_servers     INTEGER NOT NULL DEFAULT 0,
     disabled        INTEGER NOT NULL DEFAULT 0,
     must_change     INTEGER NOT NULL DEFAULT 1,
     password_at     INTEGER NOT NULL,
     created_at      INTEGER NOT NULL,
     last_login_at   INTEGER
   );

   CREATE TABLE user_servers (
     user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     connection_id   TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
     PRIMARY KEY (user_id, connection_id)
   );

   CREATE TABLE activity_log (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     at              INTEGER NOT NULL,
     username        TEXT NOT NULL,
     ip              TEXT NOT NULL,
     server          TEXT NOT NULL,
     action          TEXT NOT NULL,
     detail          TEXT NOT NULL,
     ok              INTEGER NOT NULL
   );
   CREATE INDEX idx_activity_log_time ON activity_log (at);

   ALTER TABLE pipelines ADD COLUMN owner TEXT NOT NULL DEFAULT 'owner';
   ALTER TABLE mcp_tokens ADD COLUMN created_by TEXT NOT NULL DEFAULT 'owner';`,
];

export function getDb(): DatabaseSync {
  if (storageMode() !== 'database') throw new Error('Mode database tidak aktif (STORAGE_MODE=database)');
  if (db) return db;

  mkdirSync(dataDir(), { recursive: true });
  db = new DatabaseSync(dbPath());
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();

  for (; version < MIGRATIONS.length; version++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[version]);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  rotateKeys(db);
  return db;
}

/** Setelah SECURITY_SECRET diganti: enkripsi ulang data yang masih memakai kunci lama. */
function rotateKeys(d: DatabaseSync) {
  if (!hasOldKeys()) return;
  const columns = [['connections', 'secret_enc'], ['connections', 'passphrase_enc'], ['pipelines', 'variables_enc'], ['monitor_channels', 'config_enc'], ['settings', 'value']];
  let changed = 0;
  d.exec('BEGIN');
  try {
    for (const [table, column] of columns) {
      const rows = d.prepare(`SELECT rowid AS id, ${column} AS value FROM ${table} WHERE ${column} LIKE 'v1:%'`).all() as { id: number; value: string }[];
      for (const row of rows) {
        const next = reencrypt(row.value);
        if (next) changed += Number(d.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(next, row.id).changes);
      }
    }
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
  if (changed) console.log(`[db] ${changed} data dienkripsi ulang dengan SECURITY_SECRET yang baru.`);
}

// ---------- Pengaturan ----------

export function getSetting(key: string): string | null {
  return (getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
}

export function setSetting(key: string, value: string | null) {
  if (value === null) getDb().prepare('DELETE FROM settings WHERE key = ?').run(key);
  else getDb().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

export const newId = () => randomBytes(12).toString('hex');

// ---------- Koneksi SSH ----------

export interface ConnectionSummary {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'key';
  hasSecret: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ConnectionSecret {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export function listConnections(): ConnectionSummary[] {
  const rows = getDb()
    .prepare('SELECT id, name, host, port, username, auth_type, secret_enc IS NOT NULL AS has_secret, created_at, last_used_at FROM connections ORDER BY COALESCE(last_used_at, created_at) DESC')
    .all() as any[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    host: r.host,
    port: r.port,
    username: r.username,
    authType: r.auth_type,
    hasSecret: Boolean(r.has_secret),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

/** Simpan / perbarui koneksi (unik per host+port+username). Secret opsional. */
export function saveConnection(input: ConnectionSecret & { name?: string; storeSecret: boolean }): string {
  const now = Date.now();
  const d = getDb();
  const existing = d.prepare('SELECT id FROM connections WHERE host = ? AND port = ? AND username = ?').get(input.host, input.port, input.username) as { id: string } | undefined;
  const authType = input.privateKey ? 'key' : 'password';
  const secret = input.storeSecret ? (input.privateKey || input.password || null) : null;
  const secretEnc = secret ? encrypt(secret) : null;
  const passphraseEnc = input.storeSecret && input.privateKey && input.passphrase ? encrypt(input.passphrase) : null;

  if (existing) {
    d.prepare('UPDATE connections SET name = COALESCE(NULLIF(?, \'\'), name), auth_type = ?, secret_enc = ?, passphrase_enc = ?, updated_at = ?, last_used_at = ? WHERE id = ?')
      .run(input.name || '', authType, secretEnc, passphraseEnc, now, now, existing.id);
    return existing.id;
  }
  const id = newId();
  d.prepare('INSERT INTO connections (id, name, host, port, username, auth_type, secret_enc, passphrase_enc, created_at, updated_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, input.name || '', input.host, input.port, input.username, authType, secretEnc, passphraseEnc, now, now, now);
  return id;
}

export function getConnectionSecret(id: string): ConnectionSecret | null {
  const r = getDb().prepare('SELECT host, port, username, auth_type, secret_enc, passphrase_enc FROM connections WHERE id = ?').get(id) as any;
  if (!r) return null;
  const secret = r.secret_enc ? decrypt(r.secret_enc) : undefined;
  return {
    host: r.host,
    port: r.port,
    username: r.username,
    password: r.auth_type === 'password' ? secret : undefined,
    privateKey: r.auth_type === 'key' ? secret : undefined,
    passphrase: r.passphrase_enc ? decrypt(r.passphrase_enc) : undefined,
  };
}

export function touchConnection(id: string) {
  getDb().prepare('UPDATE connections SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
}

export function renameConnection(id: string, name: string) {
  getDb().prepare('UPDATE connections SET name = ?, updated_at = ? WHERE id = ?').run(name.slice(0, 80), Date.now(), id);
}

export function forgetConnectionSecret(id: string) {
  getDb().prepare('UPDATE connections SET secret_enc = NULL, passphrase_enc = NULL, updated_at = ? WHERE id = ?').run(Date.now(), id);
}

export function deleteConnection(id: string) {
  getDb().prepare('DELETE FROM connections WHERE id = ?').run(id);
}

// ---------- Pipeline ----------

export interface StoredPipeline {
  id: string;
  name: string;
  description: string;
  variables: { key: string; value: string }[];
  steps: unknown[];
  runs: unknown[];
  createdAt: number;
  updatedAt: number;
}

function rowToPipeline(r: any): StoredPipeline {
  let variables: StoredPipeline['variables'] = [];
  try {
    variables = r.variables_enc ? JSON.parse(decrypt(r.variables_enc)) : [];
  } catch {
    variables = [];
  }
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    variables,
    steps: JSON.parse(r.steps || '[]'),
    runs: JSON.parse(r.runs || '[]'),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Variabel pipeline bisa berisi rahasia: selain admin hanya melihat miliknya sendiri (`owner`). */
export function listPipelines(owner?: string): StoredPipeline[] {
  return (getDb().prepare(`SELECT * FROM pipelines ${owner ? 'WHERE owner = ?' : ''} ORDER BY updated_at DESC`).all(...(owner ? [owner] : [])) as any[]).map(rowToPipeline);
}

const MAX_RUNS = 10;

export const pipelineOwner = (id: string) => (getDb().prepare('SELECT owner FROM pipelines WHERE id = ?').get(id) as { owner: string } | undefined)?.owner ?? null;

export function upsertPipeline(p: StoredPipeline, owner: string) {
  const vars = Array.isArray(p.variables) ? p.variables : [];
  const runs = Array.isArray(p.runs) ? p.runs.slice(0, MAX_RUNS) : [];
  getDb()
    .prepare(`INSERT INTO pipelines (id, name, description, steps, variables_enc, runs, created_at, updated_at, owner)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, steps = excluded.steps,
                variables_enc = excluded.variables_enc, runs = excluded.runs, updated_at = excluded.updated_at`)
    .run(
      p.id,
      String(p.name || 'Pipeline').slice(0, 200),
      String(p.description || '').slice(0, 2000),
      JSON.stringify(Array.isArray(p.steps) ? p.steps : []),
      vars.length ? encrypt(JSON.stringify(vars)) : null,
      JSON.stringify(runs),
      Number(p.createdAt) || Date.now(),
      Number(p.updatedAt) || Date.now(),
      owner,
    );
}

export function deletePipeline(id: string) {
  getDb().prepare('DELETE FROM pipelines WHERE id = ?').run(id);
}

// ---------- Info untuk halaman Data ----------

export function databaseInfo() {
  const d = getDb();
  const count = (table: string) => (d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  let size = 0;
  for (const suffix of ['', '-wal']) {
    try {
      size += statSync(dbPath() + suffix).size;
    } catch {
      // file WAL belum ada
    }
  }
  const runs = (d.prepare('SELECT COALESCE(SUM(json_array_length(runs)), 0) AS n FROM pipelines').get() as { n: number }).n;
  return {
    path: dbPath(),
    size,
    tables: [
      { name: 'connections', label: 'Koneksi SSH', rows: count('connections') },
      { name: 'pipelines', label: 'Pipeline', rows: count('pipelines') },
      { name: 'monitor_targets', label: 'Server dipantau', rows: count('monitor_targets') },
      { name: 'monitor_incidents', label: 'Insiden', rows: count('monitor_incidents') },
      { name: 'mcp_tokens', label: 'Token MCP', rows: count('mcp_tokens') },
    ],
    runs,
    secrets: (d.prepare('SELECT COUNT(*) AS n FROM connections WHERE secret_enc IS NOT NULL').get() as { n: number }).n,
  };
}

/** Salinan konsisten database untuk diunduh (VACUUM INTO, aman saat sedang dipakai). */
export function backupTo(file: string) {
  getDb().prepare('VACUUM INTO ?').run(file);
}
