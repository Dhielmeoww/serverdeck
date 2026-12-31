import { dbRoute, readBody } from '../../lib/db-api';
import { deleteConnection, forgetConnectionSecret, listConnections, renameConnection } from '../../lib/db';
import { mayUseServer } from '../../lib/users';
import { syncMonitor } from '../../lib/monitor/engine';
import { closeMcpSession } from '../../lib/mcp/tools';

export const prerender = false;

/** Daftar koneksi tersimpan. Tidak pernah berisi password / private key. */
export const GET = dbRoute((context) => ({ connections: listConnections().filter((c) => mayUseServer(context.locals.account, c.id)) }));

/**
 *   { action: 'rename', id, name }
 *   { action: 'forget-secret', id }   hapus password tersimpan, host tetap
 *   { action: 'delete', id }
 */
export const POST = dbRoute(async (context) => {
  const { action, id, name } = await readBody(context);
  const target = String(id ?? '');
  context.locals.auditDetail = listConnections().filter((c) => c.id === target).map((c) => `${c.username}@${c.host}${name ? ` → ${name}` : ''}`)[0];
  if (!target) throw Object.assign(new Error('ID koneksi wajib diisi'), { status: 400 });
  if (action === 'rename') renameConnection(target, String(name ?? ''));
  else if (action === 'forget-secret') {
    forgetConnectionSecret(target);
    closeMcpSession(target);
  }
  else if (action === 'delete') {
    deleteConnection(target);
    // Pemantauan server ini ikut terhapus dari database: hentikan juga prosesnya.
    syncMonitor();
    closeMcpSession(target);
  }
  else throw Object.assign(new Error(`Aksi tidak dikenal: ${action}`), { status: 400 });
  return {};
});
