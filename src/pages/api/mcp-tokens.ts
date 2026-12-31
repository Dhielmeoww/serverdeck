import { loginEnabled } from '../../lib/app-auth';
import { dbRoute, readBody } from '../../lib/db-api';
import { listConnections } from '../../lib/db';
import { createToken, deleteToken, listTokens, recentLog } from '../../lib/mcp/tokens';

export const prerender = false;

const guard = () => {
  if (!loginEnabled()) throw Object.assign(new Error('Akses MCP membutuhkan login web (SECURITY_ENABLELOGIN=true).'), { status: 403 });
};

export const GET = dbRoute(() => {
  guard();
  return {
    tokens: listTokens(),
    log: recentLog(),
    connections: listConnections().filter((c) => c.hasSecret).map((c) => ({ id: c.id, label: c.name ? `${c.name} (${c.host})` : `${c.username}@${c.host}` })),
  };
});

/** { action: 'create', name, scope, connections, days } | { action: 'delete', id } */
export const POST = dbRoute(async (context) => {
  guard();
  const input = await readBody(context);
  if (input.action === 'create') return { token: createToken(input) };
  if (input.action === 'delete') {
    deleteToken(String(input.id ?? ''));
    return {};
  }
  throw Object.assign(new Error(`Aksi tidak dikenal: ${input.action}`), { status: 400 });
});
