import type { APIRoute } from 'astro';
import { atLeast } from '../../../lib/access';
import { mayUseServer } from '../../../lib/users';
import { HostKeyError } from '../../../lib/host-keys';
import { SSHManager } from '../../../lib/ssh-session';
import { clearLegacySessionCookie } from '../../../lib/auth-cookie';
import { storageMode } from '../../../lib/config';
import { getConnectionSecret, saveConnection, touchConnection } from '../../../lib/db';
import { record, type EventKind } from '../../../lib/security-log';
import { loginEnabled } from '../../../lib/app-auth';

export const prerender = false;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * Buka sesi SSH untuk tab ini.
 *
 *   { host, port, username, password | privateKey, passphrase?, save?, hostKey? }
 *   { connectionId, password? }   koneksi tersimpan (mode database); password
 *                                 tersimpan dibuka di server, tidak pernah ke browser.
 *
 * save: { storeSecret: boolean, name?: string } menyimpan koneksi setelah login
 * berhasil. Menyimpan password hanya diizinkan bila login web aktif, supaya
 * orang yang sekadar tahu alamat ServerDeck tidak bisa memakai password tersimpan.
 */
export const POST: APIRoute = async (context) => {
  const isAdmin = atLeast(context, 'admin');
  let target = '';
  const log = (kind: EventKind) => target && record(context, kind, { username: context.locals.appUser, detail: target });
  try {
    const body = await context.request.json();
    const dbMode = storageMode() === 'database';
    // Menyimpan koneksi mengubah password yang dipakai semua orang.
    if (!isAdmin) delete body.save;

    let host = String(body.host ?? '').trim();
    let port = Number(body.port) || 22;
    let username = String(body.username ?? '').trim();
    let password: string | undefined = body.password ? String(body.password) : undefined;
    let privateKey: string | undefined = body.privateKey ? String(body.privateKey).trim() : undefined;
    let passphrase: string | undefined = body.passphrase ? String(body.passphrase) : undefined;
    const connectionId = body.connectionId ? String(body.connectionId) : '';

    // Selain admin hanya boleh membuka server yang diberikan kepadanya, bukan alamat bebas di jaringan.
    if (!isAdmin && (!connectionId || !mayUseServer(context.locals.account, connectionId))) return json({ error: 'Kamu tidak punya akses ke server ini. Hubungi admin.' }, 403);

    if (connectionId) {
      if (!dbMode) return json({ error: 'Koneksi tersimpan hanya tersedia di mode database' }, 400);
      const saved = getConnectionSecret(connectionId);
      if (!saved) return json({ error: 'Koneksi tersimpan tidak ditemukan' }, 404);
      host = saved.host;
      port = saved.port;
      username = saved.username;
      // Password yang diketik saat ini menang atas yang tersimpan.
      if (!password && !privateKey) {
        password = saved.password;
        privateKey = saved.privateKey;
        passphrase = saved.passphrase;
      }
    }

    if (!host || !username) return json({ error: 'Host dan username wajib diisi' }, 400);
    if (!password && !privateKey) {
      return json({ error: connectionId ? 'Password untuk koneksi ini tidak tersimpan. Isi password lalu coba lagi.' : 'Password atau private key wajib diisi' }, 400);
    }

    target = `${username}@${host}:${port}`;
    const { sessionId, sessionInfo } = await SSHManager.createSession({ host, port, username, password, privateKey, passphrase, owner: context.locals.loginId ?? '', user: context.locals.account?.id, hostKey: isAdmin && body.hostKey ? String(body.hostKey) : undefined });
    log('ssh_ok');
    target = '';
    clearLegacySessionCookie(context);

    let savedId: string | undefined;
    let secretStored = false;
    if (dbMode && (body.save || connectionId)) {
      const storeSecret = Boolean(body.save?.storeSecret) && loginEnabled();
      if (body.save) {
        savedId = saveConnection({ host, port, username, password, privateKey, passphrase, name: body.save.name, storeSecret });
        secretStored = storeSecret;
      } else {
        touchConnection(connectionId);
        savedId = connectionId;
      }
    }

    const system = await SSHManager.getSystemInfo(sessionId);
    return json({
      success: true,
      sessionId,
      user: sessionInfo,
      system,
      connectionId: savedId,
      secretStored,
      secretRefused: Boolean(body.save?.storeSecret) && dbMode && !loginEnabled(),
    });
  } catch (error: any) {
    if (!(error instanceof HostKeyError)) log('ssh_failed');
    else if (error.code === 'host_key_changed') log('host_key_changed');
    // Belum ada password yang terkirim: browser meminta persetujuan lalu mencoba lagi.
    if (error instanceof HostKeyError && !isAdmin) return json({ error: 'Kunci host server ini belum dikenal atau berubah. Minta admin memeriksanya dulu.' }, 409);
    if (error instanceof HostKeyError) return json({ error: error.message, code: error.code, fingerprint: error.fingerprint, previous: error.previous }, 409);
    console.error('Login error:', error?.message || error);
    return json({ error: error.message || 'Failed to connect to SSH server' }, 401);
  }
};
