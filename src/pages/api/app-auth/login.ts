import type { APIRoute } from 'astro';
import {
  attemptKey, clearFailures, createToken, forgiveFailure, lockedFor, lockMessage, loggableName, loginEnabled, loginProblem,
  recordFailure, rememberDevice, setAppCookie,
} from '../../../lib/app-auth';
import { alertAttack, alertNewDevice } from '../../../lib/security-alert';
import { record, type EventKind } from '../../../lib/security-log';
import { authenticate, changePassword, touchLogin } from '../../../lib/users';
import { checkSecondFactor, twoFactorEnabled } from '../../../lib/two-factor';

export const prerender = false;

const MAX_BODY = 8 * 1024;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

/** Endpoint ini terbuka untuk siapa saja: berhenti membaca begitu isinya tidak wajar. */
async function readSmall(request: Request): Promise<any> {
  const reader = request.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {};
  } catch {
    return {};
  }
}

/**
 * { username, password, code?, newPassword? } → { success }
 *   { needCode: true }      verifikasi dua langkah aktif
 *   { needPassword: true }  password sementara harus diganti
 */
export const POST: APIRoute = async (context) => {
  if (!loginEnabled()) return json({ success: true });
  const problem = loginProblem();
  if (problem === 'empty') return json({ error: 'Login aktif tetapi SECURITY_USERNAME / SECURITY_PASSWORD belum diatur di server.' }, 503);
  if (problem) return json({ error: 'SECURITY_PASSWORD masih memakai nilai contoh atau terlalu mudah ditebak. Ganti di server, lalu jalankan ulang container.' }, 503);

  const body = await readSmall(context.request);
  if (!body) return json({ error: 'Permintaan terlalu besar.' }, 413);

  const key = attemptKey(context);
  const wait = lockedFor(key);
  const username = String(body.username ?? '');
  const name = loggableName(username);
  if (wait) {
    record(context, 'login_blocked', { username: name });
    return json({ error: lockMessage(wait) }, 429);
  }
  // Dihitung sebelum password diperiksa: tebakan serentak tidak boleh lolos selama hash dihitung.
  const locked = recordFailure(key);
  const refuse = async (kind: EventKind, error: string, extra = {}) => {
    record(context, kind, { username: name });
    alertAttack(locked);
    // Jeda kecil memperlambat tebak-tebakan otomatis.
    await new Promise((r) => setTimeout(r, 400));
    return json({ error, ...extra }, 401);
  };
  const ask = (what: object) => {
    forgiveFailure(key);
    return json(what);
  };

  const found = await authenticate(username, String(body.password ?? ''));
  if (!found) return refuse('login_failed', 'Username atau password salah.');
  const { account, mustChange } = found;
  const code = String(body.code ?? '').trim();
  const newPassword = String(body.newPassword ?? '');
  const needCode = twoFactorEnabled(account.id);
  if (needCode && !code) return ask({ needCode });
  if (mustChange && !newPassword) return ask({ needPassword: true });
  if (needCode && !checkSecondFactor(account.id, code)) return refuse('code_failed', 'Kode verifikasi salah atau sudah dipakai.', { needCode });
  if (mustChange) {
    try {
      await changePassword(account, newPassword);
    } catch (err: any) {
      forgiveFailure(key);
      return json({ error: err.message, needPassword: true, needCode }, 400);
    }
    record(context, 'password_changed', { username: account.username });
  }

  clearFailures(key);
  touchLogin(account.id);
  const newDevice = rememberDevice(context);
  record(context, 'login_ok', { username: account.username, detail: newDevice ? 'new-device' : '' });
  if (newDevice) alertNewDevice(context, account.username);
  const { token, maxAge } = createToken(account);
  setAppCookie(context, token, maxAge);
  return json({ success: true });
};
