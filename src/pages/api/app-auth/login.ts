import type { APIRoute } from 'astro';
import {
  attemptKey, checkCredentials, clearFailures, createToken, lockedFor, loggableName, loginEnabled, loginProblem,
  recordFailure, rememberDevice, setAppCookie,
} from '../../../lib/app-auth';
import { alertAttack, alertNewDevice } from '../../../lib/security-alert';
import { record, type EventKind } from '../../../lib/security-log';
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

/** { username, password, code? } → { success } atau { needCode: true } bila verifikasi dua langkah aktif. */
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
    return json({ error: `Terlalu banyak percobaan gagal. Coba lagi dalam ${Math.ceil(wait / 60)} menit.` }, 429);
  }
  const refuse = async (kind: EventKind, error: string, extra = {}) => {
    const locked = recordFailure(key);
    record(context, kind, { username: name });
    alertAttack(locked);
    // Jeda kecil memperlambat tebak-tebakan otomatis.
    await new Promise((r) => setTimeout(r, 400));
    return json({ error, ...extra }, 401);
  };

  if (!checkCredentials(username, String(body.password ?? ''))) return refuse('login_failed', 'Username atau password salah.');
  if (twoFactorEnabled()) {
    const code = String(body.code ?? '').trim();
    if (!code) return json({ needCode: true });
    if (!checkSecondFactor(code)) return refuse('code_failed', 'Kode verifikasi salah atau sudah dipakai.', { needCode: true });
  }

  clearFailures(key);
  const newDevice = rememberDevice(context);
  record(context, 'login_ok', { username, detail: newDevice ? 'new-device' : '' });
  if (newDevice) alertNewDevice(context);
  const { token, maxAge } = createToken(username);
  setAppCookie(context, token, maxAge);
  return json({ success: true });
};
