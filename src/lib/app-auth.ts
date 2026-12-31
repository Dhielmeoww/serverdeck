/**
 * Login aplikasi (lapisan sebelum login SSH), dikendalikan environment:
 *
 *   SECURITY_ENABLELOGIN   true | false (bawaan: false)
 *   SECURITY_USERNAME      username login web
 *   SECURITY_PASSWORD      password login web
 *   SECURITY_SECRET        opsional; kunci tanda tangan cookie. Tanpa ini dibuat
 *                          acak saat start, sehingga restart = semua orang logout.
 *   SECURITY_SESSION_HOURS opsional; masa berlaku login (bawaan 12 jam)
 *
 * Cookie berisi username, waktu dibuat, dan waktu kedaluwarsa yang ditandatangani
 * HMAC. Mengganti password otomatis membatalkan semua cookie lama karena password
 * ikut membentuk kuncinya. Logout mencabut cookie itu: dicatat di database, atau
 * di memori pada mode browser.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { APIContext } from 'astro';
import { clientIp, ipBucket } from './client-ip';
import { storageMode } from './config';
import { getDb, getSetting, setSetting } from './db';

export const APP_COOKIE = 'sd_app_auth';
const DEVICE_COOKIE = 'sd_device';
const DEVICE_DAYS = 365;

/** Nilai contoh dari dokumentasi dan password yang paling sering ditebak. */
const EXAMPLE_PASSWORDS = new Set([
  'ganti-password-ini', 'ganti-dengan-password-kuat', 'change-this-password',
  'password', 'password123', 'admin', 'admin123', 'serverdeck', '12345678', '123456789', '123456', 'qwerty123',
]);
const EXAMPLE_SECRETS = new Set(['ganti-string-acak-panjang', 'ganti-dengan-string-acak-panjang', 'string-acak-panjang', 'change-to-a-long-random-string']);

// Saat dev, muat .env ke process.env. Sengaja tidak memakai import.meta.env:
// Vite bisa menanam nilainya ke hasil build, sehingga password ikut masuk ke dist/.
if (import.meta.env.DEV) {
  try {
    // Ada di Node >= 20.12; @types/node terpasang belum memuatnya.
    (process as NodeJS.Process & { loadEnvFile?: (path?: string) => void }).loadEnvFile?.();
  } catch {
    // .env tidak ada: pakai environment yang tersedia.
  }
}

// Selalu dibaca saat runtime (Docker -e / compose / .env di dev).
function env(name: string): string | undefined {
  const value = process.env[name];
  return typeof value === 'string' ? value : undefined;
}

const truthy = (value?: string) => ['1', 'true', 'yes', 'on'].includes((value || '').trim().toLowerCase());

const RANDOM_SECRET = randomBytes(32).toString('hex');

export function loginEnabled(): boolean {
  return truthy(env('SECURITY_ENABLELOGIN'));
}

/** Login aktif tapi kredensialnya kosong atau masih contoh: semua akses ditolak (fail closed). */
export function loginProblem(): 'empty' | 'example' | null {
  if (!loginEnabled()) return null;
  if (!env('SECURITY_USERNAME') || !env('SECURITY_PASSWORD')) return 'empty';
  return EXAMPLE_PASSWORDS.has(env('SECURITY_PASSWORD')!.trim().toLowerCase()) ? 'example' : null;
}
export const loginMisconfigured = () => loginProblem() !== null;

/** Kunci enkripsi yang tertulis di dokumentasi bisa dipakai siapa pun untuk membuka file backup. */
export const exampleSecret = () => EXAMPLE_SECRETS.has((env('SECURITY_SECRET') ?? '').trim());
export const shortPassword = () => loginEnabled() && (env('SECURITY_PASSWORD') ?? '').length < 12;
export const loginUser = () => env('SECURITY_USERNAME') ?? '';

/** Password yang salah ketik di kolom username tidak boleh masuk log. */
export const loggableName = (name: string) => (env('SECURITY_PASSWORD') && name.includes(env('SECURITY_PASSWORD')!) ? '***' : name);

function sessionHours(): number {
  const hours = Number(env('SECURITY_SESSION_HOURS'));
  return Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24 * 30) : 12;
}

function signingKey(): Buffer {
  const secret = env('SECURITY_SECRET') || RANDOM_SECRET;
  return createHash('sha256')
    .update(`${secret}\0${env('SECURITY_USERNAME') ?? ''}\0${env('SECURITY_PASSWORD') ?? ''}`)
    .digest();
}

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

function sign(payload: string): string {
  return createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  // Bandingkan hash, bukan string mentah: panjang berbeda tidak bocor lewat waktu.
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function checkCredentials(username: string, password: string): boolean {
  if (loginMisconfigured()) return false;
  const userOk = safeEqual(username, env('SECURITY_USERNAME') || '');
  const passOk = safeEqual(password, env('SECURITY_PASSWORD') || '');
  return userOk && passOk;
}

export function createToken(username: string): { token: string; maxAge: number } {
  const maxAge = Math.round(sessionHours() * 3600);
  const now = Date.now();
  const payload = b64url(JSON.stringify({ u: username, id: randomBytes(12).toString('hex'), iat: now, exp: now + maxAge * 1000 }));
  return { token: `${payload}.${sign(payload)}`, maxAge };
}

// ---------- Pencabutan ----------

const revoked = new Map<string, number>();
const inDatabase = () => storageMode() === 'database';

function isRevoked(id: string, issuedAt: number): boolean {
  if (revoked.has(id)) return true;
  if (!inDatabase()) return false;
  if (issuedAt <= Number(getSetting('logins_valid_after') ?? 0)) return true;
  return Boolean(getDb().prepare('SELECT 1 FROM revoked_logins WHERE id = ?').get(id));
}

/** Cookie ini tidak berlaku lagi, termasuk salinannya. */
export function revokeToken(token?: string) {
  const data = readToken(token);
  if (!data) return;
  const now = Date.now();
  for (const [id, exp] of revoked) if (exp < now) revoked.delete(id);
  revoked.set(data.id, data.exp);
  if (!inDatabase()) return;
  getDb().prepare('DELETE FROM revoked_logins WHERE expires_at < ?').run(now);
  getDb().prepare('INSERT OR IGNORE INTO revoked_logins (id, expires_at) VALUES (?, ?)').run(data.id, data.exp);
}

/** Keluarkan semua browser yang sedang login. */
export const revokeAllTokens = () => setSetting('logins_valid_after', String(Date.now()));

export const verifyToken = (token?: string): string | null => readToken(token)?.u ?? null;

export function readToken(token?: string): { u: string; id: string; iat: number; exp: number } | null {
  if (!token || loginMisconfigured()) return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;

  const expected = sign(payload);
  if (expected.length !== signature.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof data.exp !== 'number' || data.exp < Date.now()) return null;
    if (typeof data.u !== 'string' || typeof data.id !== 'string' || typeof data.iat !== 'number') return null;
    return isRevoked(data.id, data.iat) ? null : data;
  } catch {
    return null;
  }
}

/** Cookie Secure bila diakses lewat HTTPS (langsung atau di balik reverse proxy). */
export function isSecureRequest(context: Pick<APIContext, 'url' | 'request'>): boolean {
  return context.url.protocol === 'https:' || context.request.headers.get('x-forwarded-proto')?.split(',')[0].trim() === 'https';
}

export function setAppCookie(context: APIContext, token: string, maxAge: number) {
  context.cookies.set(APP_COOKIE, token, {
    path: '/',
    httpOnly: true,
    // Lax: tetap terkirim saat membuka link/bookmark, tidak terkirim pada POST lintas situs.
    sameSite: 'lax',
    secure: isSecureRequest(context),
    maxAge,
  });
}

// ---------- Perangkat yang dikenal ----------

/**
 * Di balik reverse proxy semua pengunjung tampak dari satu alamat, sehingga orang
 * lain yang salah password bisa mengunci pemiliknya. Browser yang pernah berhasil
 * login karena itu punya jatah percobaan sendiri. Cookie ini bukan tanda login.
 */
export function attemptKey(context: APIContext): string {
  const [id, signature] = (context.cookies.get(DEVICE_COOKIE)?.value ?? '').split('.');
  if (id && signature && safeEqual(sign(`device:${id}`), signature)) return `device:${id}`;
  return `ip:${ipBucket(clientIp(context))}`;
}

/** true bila browser ini belum pernah login. */
export function rememberDevice(context: APIContext): boolean {
  if (attemptKey(context).startsWith('device:')) return false;
  const id = randomBytes(12).toString('hex');
  context.cookies.set(DEVICE_COOKIE, `${id}.${sign(`device:${id}`)}`, {
    path: '/', httpOnly: true, sameSite: 'strict', secure: isSecureRequest(context), maxAge: DEVICE_DAYS * 86_400,
  });
  return true;
}

export function clearAppCookie(context: APIContext) {
  revokeToken(context.cookies.get(APP_COOKIE)?.value);
  context.cookies.delete(APP_COOKIE, { path: '/' });
}

// ---------- Kebijakan dan pembatas percobaan login ----------

export interface LoginPolicy { maxAttempts: number; lockMinutes: number; alertAttack: boolean; alertDevice: boolean }

const DEFAULT_POLICY: LoginPolicy = { maxAttempts: 5, lockMinutes: 5, alertAttack: true, alertDevice: true };

function normalizePolicy(input: any): LoginPolicy {
  const within = (value: unknown, min: number, max: number, fallback: number) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  return {
    maxAttempts: within(input?.maxAttempts, 3, 10, DEFAULT_POLICY.maxAttempts),
    lockMinutes: within(input?.lockMinutes, 5, 1440, DEFAULT_POLICY.lockMinutes),
    alertAttack: input?.alertAttack !== false,
    alertDevice: input?.alertDevice !== false,
  };
}

export function loginPolicy(): LoginPolicy {
  const saved = inDatabase() ? getSetting('login_policy') : null;
  return saved ? normalizePolicy(JSON.parse(saved)) : DEFAULT_POLICY;
}

export function saveLoginPolicy(input: any): LoginPolicy {
  const policy = normalizePolicy(input);
  setSetting('login_policy', JSON.stringify(policy));
  return policy;
}

// Di memori. `until` terisi saat terkunci.
const attempts = new Map<string, { count: number; first: number; until: number }>();
const expired = (e: { first: number; until: number }, now: number) => (e.until ? e.until <= now : now - e.first > loginPolicy().lockMinutes * 60_000);

/** Sisa detik terkunci, atau 0 bila boleh mencoba. */
export function lockedFor(key: string): number {
  const left = (attempts.get(key)?.until ?? 0) - Date.now();
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

/** true bila kegagalan ini yang membuatnya terkunci. */
export function recordFailure(key: string): boolean {
  const now = Date.now();
  let entry = attempts.get(key);
  if (!entry || expired(entry, now)) attempts.set(key, (entry = { count: 0, first: now, until: 0 }));
  entry.count++;
  const { maxAttempts, lockMinutes } = loginPolicy();
  if (entry.until || entry.count < maxAttempts) return false;
  entry.until = now + lockMinutes * 60_000;
  return true;
}

export function clearFailures(key: string) {
  attempts.delete(key);
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of attempts) if (expired(entry, now)) attempts.delete(key);
}, 5 * 60_000).unref?.();
