import { confirmPassword, loginEnabled, revokeLogins } from '../../lib/app-auth';
import { dbRoute, readBody } from '../../lib/db-api';
import { listConnections } from '../../lib/db';
import { deleteTokensOf } from '../../lib/mcp/tokens';
import { alertChange } from '../../lib/security-alert';
import { record } from '../../lib/security-log';
import { SSHManager } from '../../lib/ssh-session';
import { disableTwoFactor, twoFactorEnabled } from '../../lib/two-factor';
import { deleteUser, listUsers, ownerAccount, resetPassword, saveUser, setUserDisabled, usernameOf } from '../../lib/users';

export const prerender = false;

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** Hanya admin, lihat lib/access.ts. */
export const GET = dbRoute((context) => ({
  me: context.locals.account?.id ?? null,
  owner: { username: ownerAccount().username, twoFactor: twoFactorEnabled() },
  users: listUsers().map((u) => ({ ...u, twoFactor: twoFactorEnabled(u.id) })),
  connections: listConnections().map((c) => ({ id: c.id, label: c.name ? `${c.name} (${c.host})` : `${c.username}@${c.host}` })),
}));

/**
 * Semua aksi butuh password admin yang sedang login (`confirm`): cookie curian saja
 * tidak cukup untuk membuat akun baru.
 *   { action: 'save', id?, username, role, servers, allServers } → password sementara untuk akun baru
 *   { action: 'reset-password' | 'reset-2fa' | 'disable' | 'enable' | 'delete', id }
 */
export const POST = dbRoute(async (context) => {
  if (!loginEnabled()) throw fail('Butuh login web (SECURITY_ENABLELOGIN=true).', 403);
  const body = await readBody(context);
  const id = String(body.id ?? '');
  const name = id ? usernameOf(id) : String(body.username ?? '').trim();
  context.locals.auditDetail = [name, body.role].filter(Boolean).join(' → ');
  await confirmPassword(context, String(body.confirm ?? ''));
  if (id && id === context.locals.account?.id) throw fail('Akunmu sendiri tidak bisa diubah dari sini.');

  const log = (detail: string) => record(context, 'user_changed', { username: context.locals.appUser, detail });

  switch (body.action) {
    case 'save': {
      const res = await saveUser(body);
      if (res.previous) {
        SSHManager.closeUser(res.id);
        if (res.role !== 'admin') deleteTokensOf(res.id);
      }
      log(`${name}: ${res.previous && res.previous !== res.role ? `${res.previous} → ` : ''}${res.role}`);
      if (res.role === 'admin' && res.previous !== 'admin') alertChange(context, 'admin_added');
      return { id: res.id, password: res.password };
    }
    case 'reset-password': {
      const password = await resetPassword(id);
      revokeLogins(id);
      SSHManager.closeUser(id);
      log(`${name}: reset password`);
      return { password };
    }
    case 'reset-2fa':
      disableTwoFactor(id);
      log(`${name}: reset 2FA`);
      alertChange(context, 'twofa_reset');
      return {};
    case 'disable':
    case 'enable':
      setUserDisabled(id, body.action === 'disable');
      if (body.action === 'disable') {
        revokeLogins(id);
        SSHManager.closeUser(id);
        deleteTokensOf(id);
      }
      log(`${name}: ${body.action}`);
      return {};
    case 'delete':
      deleteUser(id);
      SSHManager.closeUser(id);
      deleteTokensOf(id);
      log(`${name}: delete`);
      return {};
    default:
      throw fail(`Aksi tidak dikenal: ${body.action}`);
  }
});
