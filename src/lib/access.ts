/** Izin per peran. Endpoint yang tidak tercantum hanya untuk admin. */
import type { APIContext } from 'astro';
import { loginEnabled } from './app-auth';
import type { Role } from './users';

const RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

const ACCESS: Record<string, { GET?: Role; POST?: Role }> = {
  '/api/app/config': { GET: 'viewer' },
  '/api/auth/login': { POST: 'viewer' },
  '/api/auth/logout': { POST: 'viewer' },
  '/api/auth/status': { GET: 'viewer' },
  '/api/connections': { GET: 'viewer' },
  // Keamanan akun sendiri; kebijakan bersama diperiksa lagi di endpoint-nya.
  '/api/security': { GET: 'viewer', POST: 'viewer' },
  '/api/monitor': { GET: 'viewer', POST: 'operator' },
  '/api/storage': { GET: 'viewer' },
  '/api/files/list': { GET: 'viewer' },
  '/api/docker/info': { GET: 'viewer' },
  '/api/docker/container': { GET: 'viewer' },
  '/api/docker/containers': { GET: 'viewer', POST: 'operator' },
  '/api/docker/images': { GET: 'viewer', POST: 'operator' },
  '/api/docker/volumes': { GET: 'viewer', POST: 'operator' },
  '/api/docker/logs': { GET: 'viewer' },
  '/api/docker/deploy': { POST: 'operator' },
  '/api/docker/console': { GET: 'operator', POST: 'operator' },
  '/api/console': { GET: 'operator', POST: 'operator' },
  // Log login server memuat username dan alamat orang lain.
  '/api/server-logins': { GET: 'operator' },
  '/api/exec': { POST: 'operator' },
  '/api/files/read': { GET: 'operator' },
  '/api/files/download': { GET: 'operator' },
  '/api/files/save': { POST: 'operator' },
  '/api/files/upload': { POST: 'operator' },
  '/api/files/mkdir': { POST: 'operator' },
  '/api/files/rename': { POST: 'operator' },
  '/api/files/delete': { POST: 'operator' },
  '/api/files/chmod': { POST: 'operator' },
  '/api/pipelines': { GET: 'operator', POST: 'operator' },
  '/api/hermes': { GET: 'operator', POST: 'operator' },
  '/api/lakehouse': { GET: 'operator', POST: 'operator' },
};

type Context = Pick<APIContext, 'locals'>;

/** Tanpa login web tidak ada akun, sehingga semuanya terbuka seperti admin. */
export const roleOf = (context: Context): Role => context.locals.account?.role ?? (loginEnabled() ? 'viewer' : 'admin');
export const atLeast = (context: Context, role: Role) => RANK[roleOf(context)] >= RANK[role];

export function minimumRole(method: string, path: string): Role {
  const rule = ACCESS[path];
  return (method === 'GET' || method === 'HEAD' ? rule?.GET : method === 'POST' ? rule?.POST : undefined) ?? 'admin';
}

export const DENIED = 'Peranmu tidak punya izin untuk tindakan ini.';

/** Untuk endpoint yang izinnya bergantung pada aksinya. */
export function need(context: Context, role: Role) {
  if (!atLeast(context, role)) throw Object.assign(new Error(DENIED), { status: 403 });
}
