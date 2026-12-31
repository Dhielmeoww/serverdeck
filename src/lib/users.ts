/**
 * Akun login web. Akun utama berasal dari SECURITY_USERNAME / SECURITY_PASSWORD
 * dan selalu admin, jadi pemilik server tidak bisa terkunci dari dalam aplikasi.
 * Akun lain disimpan di database (mode database).
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { storageMode } from './config';
import { getDb, newId, setSetting } from './db';
import { base32 } from './totp';

export const ROLES = ['viewer', 'operator', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export interface Account { id: string; username: string; role: Role; /** null = semua server */ servers: string[] | null }

export const OWNER = 'owner';
const TEMP_MS = 7 * 86_400_000;
const inDatabase = () => storageMode() === 'database';
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

const COMMON = new Set(['password', 'password123', 'admin', 'admin123', 'serverdeck', '12345678', '123456789', '123456', '123456789012', 'qwerty123', 'qwertyuiop12', 'passwordpassword']);
export const isCommonPassword = (password: string) => COMMON.has(password.trim().toLowerCase());

export const ownerAccount = (): Account => ({ id: OWNER, username: process.env.SECURITY_USERNAME ?? '', role: 'admin', servers: null });

// ---------- Password ----------

const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => scrypt(password.normalize('NFKC'), salt, 32, COST, (err, key) => (err ? reject(err) : resolve(key))));

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString('base64')}:${(await derive(password, salt)).toString('base64')}`;
}

const DUMMY = `scrypt:${randomBytes(16).toString('base64')}:${randomBytes(32).toString('base64')}`;
async function matches(password: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split(':');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64')), Buffer.from(hash, 'base64'));
}

const equal = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

function assertStrong(password: string, username: string) {
  if (password.length < 12) throw fail('Password minimal 12 karakter.');
  if (password.length > 200) throw fail('Password terlalu panjang.');
  if (isCommonPassword(password) || password.toLowerCase().includes(username.toLowerCase())) throw fail('Password terlalu mudah ditebak.');
}

// ---------- Membaca akun ----------

function toAccount(row: any): Account {
  const servers = row.all_servers ? null : (getDb().prepare('SELECT connection_id AS id FROM user_servers WHERE user_id = ?').all(row.id) as { id: string }[]).map((r) => r.id);
  return { id: row.id, username: row.username, role: row.role, servers };
}

/** Akun yang masih aktif. Dibaca di setiap permintaan, jadi perubahan izin langsung berlaku. */
export function findAccount(id: string): Account | null {
  if (id === OWNER) return ownerAccount();
  if (!inDatabase()) return null;
  const row = getDb().prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(id);
  return row ? toAccount(row) : null;
}

/** Selalu menghitung satu hash, supaya lamanya jawaban tidak membocorkan username mana yang ada. */
export async function authenticate(username: string, password: string): Promise<{ account: Account; mustChange: boolean } | null> {
  const isOwner = equal(username, process.env.SECURITY_USERNAME ?? '') && Boolean(username);
  const row = !isOwner && inDatabase() ? (getDb().prepare('SELECT * FROM users WHERE username = ? AND disabled = 0').get(username) as any) : null;
  const hashOk = await matches(password.slice(0, 1000), row?.password_hash ?? DUMMY);
  if (isOwner) return equal(password, process.env.SECURITY_PASSWORD ?? '') ? { account: ownerAccount(), mustChange: false } : null;
  if (!row || !hashOk) return null;
  // Password sementara yang tidak pernah dipakai tidak boleh berlaku selamanya.
  if (row.must_change && row.password_at < Date.now() - TEMP_MS) return null;
  return { account: toAccount(row), mustChange: Boolean(row.must_change) };
}

export const mayUseServer = (account: Account | undefined, connectionId: string) => !account?.servers || account.servers.includes(connectionId);

// ---------- Mengubah akun ----------

export async function changePassword(account: Account, next: string) {
  if (account.id === OWNER) throw fail('Password akun utama diatur lewat SECURITY_PASSWORD di server.');
  assertStrong(next, account.username);
  const row = getDb().prepare('SELECT password_hash FROM users WHERE id = ?').get(account.id) as { password_hash: string } | undefined;
  if (!row) throw fail('Akun tidak ditemukan.', 404);
  if (await matches(next, row.password_hash)) throw fail('Password baru harus berbeda dari yang lama.');
  getDb().prepare('UPDATE users SET password_hash = ?, must_change = 0, password_at = ? WHERE id = ?').run(await hashPassword(next), Date.now(), account.id);
}

export const touchLogin = (id: string) => {
  if (id !== OWNER) getDb().prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), id);
};

export function listUsers() {
  return (getDb().prepare('SELECT * FROM users ORDER BY username').all() as any[]).map((r) => ({
    ...toAccount(r), disabled: Boolean(r.disabled), pending: Boolean(r.must_change), lastLoginAt: r.last_login_at as number | null,
  }));
}

const temporaryPassword = () => base32(randomBytes(15)).match(/.{4}/g)!.join('-');

export async function resetPassword(id: string): Promise<string> {
  const password = temporaryPassword();
  const { changes } = getDb().prepare('UPDATE users SET password_hash = ?, must_change = 1, password_at = ? WHERE id = ?').run(await hashPassword(password), Date.now(), id);
  if (!changes) throw fail('Akun tidak ditemukan.', 404);
  return password;
}

/** Buat atau ubah akun. Akun baru mendapat password sementara yang wajib diganti saat login pertama. */
export async function saveUser(input: any): Promise<{ id: string; password?: string; role: Role; previous: Role | null }> {
  const role = ROLES.find((r) => r === input.role);
  if (!role) throw fail('Peran tidak dikenal.');
  const d = getDb();
  const all = role === 'admin' || input.allServers === true ? 1 : 0;
  const known = new Set((d.prepare('SELECT id FROM connections').all() as { id: string }[]).map((c) => c.id));
  const servers = all ? [] : [...new Set((Array.isArray(input.servers) ? input.servers : []).map(String))].filter((s) => known.has(s as string)) as string[];

  const existing = input.id ? (d.prepare('SELECT id, role FROM users WHERE id = ?').get(String(input.id)) as { id: string; role: Role } | undefined) : undefined;
  if (input.id && !existing) throw fail('Akun tidak ditemukan.', 404);
  const id = existing?.id ?? newId();
  const password = existing ? undefined : temporaryPassword();
  const username = String(input.username ?? '').trim();
  const hash = password && (await hashPassword(password));
  if (!existing) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._@-]{2,63}$/u.test(username)) throw fail('Username 3–64 karakter: huruf, angka, titik, garis, atau @.');
    if (username.toLowerCase() === (process.env.SECURITY_USERNAME ?? '').toLowerCase() || d.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw fail('Username ini sudah dipakai.');
  }
  d.exec('BEGIN');
  try {
    if (existing) d.prepare('UPDATE users SET role = ?, all_servers = ? WHERE id = ?').run(role, all, id);
    else d.prepare('INSERT INTO users (id, username, password_hash, role, all_servers, must_change, password_at, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run(id, username, hash!, role, all, Date.now(), Date.now());
    d.prepare('DELETE FROM user_servers WHERE user_id = ?').run(id);
    for (const s of servers) d.prepare('INSERT INTO user_servers (user_id, connection_id) VALUES (?, ?)').run(id, s);
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
  return { id, password, role, previous: existing?.role ?? null };
}

export function setUserDisabled(id: string, disabled: boolean) {
  if (!getDb().prepare('UPDATE users SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, id).changes) throw fail('Akun tidak ditemukan.', 404);
}

export function deleteUser(id: string) {
  if (!getDb().prepare('DELETE FROM users WHERE id = ?').run(id).changes) throw fail('Akun tidak ditemukan.', 404);
  // Pipeline miliknya menjadi milik akun utama, tidak ikut hilang.
  getDb().prepare('UPDATE pipelines SET owner = ? WHERE owner = ?').run(OWNER, id);
  setSetting(`totp:${id}`, null);
  setSetting(`logins_valid_after:${id}`, null);
}

export const usernameOf = (id: string) => (getDb().prepare('SELECT username FROM users WHERE id = ?').get(id) as { username: string } | undefined)?.username ?? '';
