import qrcode from 'qrcode-generator';
import {
  attemptKey, checkCredentials, clearAppCookie, clearFailures, exampleSecret, isSecureRequest, lockedFor, loginEnabled,
  loginPolicy, loginUser, recordFailure, revokeAllTokens, saveLoginPolicy, shortPassword,
} from '../../lib/app-auth';
import { clientIp, proxyHidesIp } from '../../lib/client-ip';
import { dbRoute, readBody } from '../../lib/db-api';
import { ipInfo } from '../../lib/geoip';
import { activeChannels } from '../../lib/monitor/store';
import { alertAttack, alertChange } from '../../lib/security-alert';
import { record, type EventKind } from '../../lib/security-log';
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

export const GET = dbRoute((context) => ({
  loginEnabled: loginEnabled(),
  twoFactor: twoFactorEnabled(),
  recoveryLeft: twoFactorEnabled() ? recoveryLeft() : 0,
  exampleSecret: exampleSecret(),
  shortPassword: shortPassword(),
  https: isSecureRequest(context),
  channels: countChannels(),
  policy: loginPolicy(),
  ip: { address: clientIp(context), hidden: proxyHidesIp(context), ...ipInfo(clientIp(context)) },
}));

/**
 *   { action: 'setup', password }          kunci baru dan kode QR, belum aktif
 *   { action: 'enable', code }             aktifkan, kembalikan kode pemulihan
 *   { action: 'disable', password, code }
 *   { action: 'policy', maxAttempts, lockMinutes, alertAttack, alertDevice }
 *   { action: 'logout-all' }               keluarkan semua browser, termasuk yang ini
 */
export const POST = dbRoute(async (context) => {
  if (!loginEnabled()) throw fail('Butuh login web (SECURITY_ENABLELOGIN=true).', 403);
  const body = await readBody(context);

  // Cookie curian tidak cukup untuk mengubah 2FA, dan tidak bisa dipakai menebak password.
  const key = attemptKey(context);
  const username = context.locals.appUser;
  const verify = (ok: boolean, message: string, kind: EventKind = 'login_failed') => {
    if (ok) return;
    const nowLocked = recordFailure(key);
    record(context, kind, { username });
    alertAttack(nowLocked);
    throw fail(message, 403);
  };
  const locked = () => {
    const wait = lockedFor(key);
    if (wait) throw fail(`Terlalu banyak percobaan gagal. Coba lagi dalam ${Math.ceil(wait / 60)} menit.`, 429);
  };

  switch (body.action) {
    case 'setup': {
      locked();
      if (twoFactorEnabled()) throw fail('Verifikasi dua langkah sudah aktif.');
      verify(checkCredentials(loginUser(), String(body.password ?? '')), 'Password salah.');
      clearFailures(key);
      const secret = beginSetup();
      const qr = qrcode(0, 'M');
      qr.addData(totpUri(secret, loginUser()));
      qr.make();
      return { secret, qr: qr.createDataURL(5, 10) };
    }
    case 'enable': {
      locked();
      if (twoFactorEnabled()) throw fail('Verifikasi dua langkah sudah aktif.');
      const recovery = finishSetup(String(body.code ?? ''));
      verify(recovery !== null, 'Kode salah. Pastikan jam di ponsel dan server tepat.', 'code_failed');
      record(context, 'twofa_on', { username });
      return { recovery };
    }
    case 'disable':
      locked();
      verify(checkCredentials(loginUser(), String(body.password ?? '')), 'Password salah.');
      verify(checkSecondFactor(String(body.code ?? '')), 'Kode verifikasi salah atau sudah dipakai.', 'code_failed');
      clearFailures(key);
      disableTwoFactor();
      record(context, 'twofa_off', { username });
      alertChange(context, 'twofa_off');
      return {};
    case 'policy': {
      const before = loginPolicy();
      const policy = saveLoginPolicy(body);
      record(context, 'policy_changed', { username, detail: `${policy.maxAttempts}x / ${policy.lockMinutes}m` });
      if ((before.alertAttack && !policy.alertAttack) || (before.alertDevice && !policy.alertDevice)) alertChange(context, 'alerts_off');
      return { policy };
    }
    case 'logout-all':
      record(context, 'logout_all', { username });
      revokeAllTokens();
      SSHManager.closeOwned();
      clearAppCookie(context);
      return {};
    default:
      throw fail(`Aksi tidak dikenal: ${body.action}`);
  }
});
