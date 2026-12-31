import qrcode from 'qrcode-generator';
import type { APIContext } from 'astro';
import { atLeast, need, roleOf } from '../../lib/access';
import {
  attemptKey, clearAppCookie, confirmPassword, createToken, exampleSecret, isSecureRequest, lockedFor, lockMessage, loginEnabled,
  loginPolicy, recordFailure, revokeLogins, saveLoginPolicy, setAppCookie, shortPassword,
} from '../../lib/app-auth';
import { changePassword, OWNER } from '../../lib/users';
import { clientIp, proxyHidesIp } from '../../lib/client-ip';
import { dbRoute, readBody } from '../../lib/db-api';
import { ipInfo } from '../../lib/geoip';
import { activeChannels } from '../../lib/monitor/store';
import { alertAttack, alertChange } from '../../lib/security-alert';
import { record } from '../../lib/security-log';
import { SSHManager } from '../../lib/ssh-session';
import { totpUri } from '../../lib/totp';
import { beginSetup, checkSecondFactor, disableTwoFactor, finishSetup, recoveryLeft, twoFactorEnabled } from '../../lib/two-factor';

export const prerender = false;

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

function countChannels(): number {
  try {
    return activeChannels().length;
  } catch {
    return 0;
  }
}

const userOf = (context: APIContext) => context.locals.account?.id ?? OWNER;

/** Setiap akun melihat keamanan akunnya sendiri; pemeriksaan sistem hanya untuk admin. */
export const GET = dbRoute((context) => {
  const user = userOf(context);
  const own = { loginEnabled: loginEnabled(), role: roleOf(context), isOwner: user === OWNER, twoFactor: twoFactorEnabled(user), recoveryLeft: twoFactorEnabled(user) ? recoveryLeft(user) : 0 };
  if (!atLeast(context, 'admin')) return own;
  return {
    ...own,
    exampleSecret: exampleSecret(),
    shortPassword: shortPassword(),
    https: isSecureRequest(context),
    channels: countChannels(),
    policy: loginPolicy(),
    ip: { address: clientIp(context), hidden: proxyHidesIp(context), ...ipInfo(clientIp(context)) },
  };
});

/**
 *   { action: 'setup', password }          kunci baru dan kode QR, belum aktif
 *   { action: 'enable', code }             aktifkan, kembalikan kode pemulihan
 *   { action: 'disable', password, code }
 *   { action: 'password', password, newPassword }
 *   { action: 'logout-all' }               keluarkan semua browser akun ini, termasuk yang ini
 *   { action: 'policy', maxAttempts, lockMinutes, alertAttack, alertDevice }   khusus admin
 */
export const POST = dbRoute(async (context) => {
  if (!loginEnabled()) throw fail('Butuh login web (SECURITY_ENABLELOGIN=true).', 403);
  const body = await readBody(context);
  const account = context.locals.account!;
  const username = account.username;
  // Cookie curian tidak cukup untuk mengubah 2FA, dan tidak bisa dipakai menebak kodenya.
  const checkCode = (ok: () => boolean, message: string) => {
    const key = attemptKey(context);
    const wait = lockedFor(key);
    if (wait) throw fail(lockMessage(wait), 429);
    if (ok()) return;
    const locked = recordFailure(key);
    record(context, 'code_failed', { username });
    alertAttack(locked);
    throw fail(message, 403);
  };

  switch (body.action) {
    case 'setup': {
      if (twoFactorEnabled(account.id)) throw fail('Verifikasi dua langkah sudah aktif.');
      await confirmPassword(context, String(body.password ?? ''));
      const secret = beginSetup(account.id);
      const qr = qrcode(0, 'M');
      qr.addData(totpUri(secret, username));
      qr.make();
      return { secret, qr: qr.createDataURL(5, 10) };
    }
    case 'enable': {
      if (twoFactorEnabled(account.id)) throw fail('Verifikasi dua langkah sudah aktif.');
      let recovery: string[] | null = null;
      checkCode(() => (recovery = finishSetup(account.id, String(body.code ?? ''))) !== null, 'Kode salah. Pastikan jam di ponsel dan server tepat.');
      record(context, 'twofa_on', { username });
      return { recovery };
    }
    case 'disable':
      await confirmPassword(context, String(body.password ?? ''));
      checkCode(() => checkSecondFactor(account.id, String(body.code ?? '')), 'Kode verifikasi salah atau sudah dipakai.');
      disableTwoFactor(account.id);
      record(context, 'twofa_off', { username });
      alertChange(context, 'twofa_off');
      return {};
    case 'password': {
      await confirmPassword(context, String(body.password ?? ''));
      await changePassword(account, String(body.newPassword ?? ''));
      record(context, 'password_changed', { username });
      // Semua browser lain harus login lagi; yang ini mendapat cookie baru.
      revokeLogins(account.id);
      SSHManager.closeUser(account.id);
      await new Promise((r) => setTimeout(r, 2));
      const { token, maxAge } = createToken(account);
      setAppCookie(context, token, maxAge);
      return {};
    }
    case 'logout-all':
      record(context, 'logout_all', { username });
      revokeLogins(account.id);
      SSHManager.closeUser(account.id);
      clearAppCookie(context);
      return {};
    case 'policy': {
      need(context, 'admin');
      const before = loginPolicy();
      const policy = saveLoginPolicy(body);
      record(context, 'policy_changed', { username, detail: `${policy.maxAttempts}x / ${policy.lockMinutes}m` });
      if ((before.alertAttack && !policy.alertAttack) || (before.alertDevice && !policy.alertDevice)) alertChange(context, 'alerts_off');
      return { policy };
    }
    default:
      throw fail(`Aksi tidak dikenal: ${body.action}`);
  }
});
