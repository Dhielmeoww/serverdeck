import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { APP_COOKIE, loginEnabled, readToken } from './lib/app-auth';
import { atLeast, DENIED, minimumRole } from './lib/access';
import { watch } from './lib/activity';
import { alertAttack } from './lib/security-alert';
import { secureHeaders } from './lib/headers';
import { record } from './lib/security-log';
import { startMonitor } from './lib/monitor/engine';

// Pemantauan berjalan di latar belakang selama proses hidup, tanpa perlu tab browser terbuka.
startMonitor();

// Boleh diakses tanpa login aplikasi.
// /mcp memeriksa token Bearer miliknya sendiri (src/pages/mcp.ts).
// Logout publik: hanya menghapus cookie milik pemanggil, tetap berguna saat login sudah kedaluwarsa.
const PUBLIC_PATHS = new Set(['/login', '/api/app-auth/login', '/api/app-auth/logout', '/api/health', '/mcp']);

// Alamat yang hanya dicari pemindai celah otomatis.
const PROBE = /\/\.(env|git|aws|ssh|svn|vscode|ds_store|htaccess)|\/(wp-|xmlrpc|phpmyadmin|pma\b|adminer|cgi-bin|actuator|vendor\/|solr|boaform|hnap1|server-status)|\.(php\d?|aspx?|jsp|cgi|sql|bak|zip|tar\.gz)$/i;

/**
 * Gerbang login aplikasi. Aktif hanya bila SECURITY_ENABLELOGIN=true; saat
 * aktif, semua halaman dan API (termasuk login SSH) butuh cookie yang valid.
 */
export const onRequest = defineMiddleware(async (context, next) => secureHeaders(context, await gate(context, next)));

const json = (data: unknown, status: number) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

/** Jalankan permintaan lalu catat di log aktivitas. */
async function logged(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const entry = watch(context);
  const res = await next();
  await entry?.finish(res.status);
  return res;
}

async function gate(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const path = context.url.pathname;

  if (!loginEnabled()) {
    if (path === '/login') return context.redirect('/');
    return logged(context, next);
  }

  if (path.startsWith('/_astro/') || path === '/favicon.ico') return next();

  // Klien MCP mencari server OAuth di sini saat tokennya ditolak. Jawab 404, bukan
  // halaman login, supaya pesan yang tampil adalah "token tidak valid".
  if (path.startsWith('/.well-known/')) {
    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  }

  const login = readToken(context.cookies.get(APP_COOKIE)?.value);
  const user = login?.account.username;
  context.locals.account = login?.account;
  context.locals.appUser = user;
  context.locals.failedLogin = (locked) => {
    record(context, 'login_failed', { username: user });
    alertAttack(locked);
  };
  context.locals.loginId = login?.id;

  if (PUBLIC_PATHS.has(path)) {
    if (path === '/login' && user) return context.redirect('/');
    return next();
  }

  if (user) {
    // Pola rute yang dipakai, bukan alamatnya: variasi penulisan alamat tidak boleh melewati pemeriksaan.
    const route = context.routePattern;
    if ((route.startsWith('/api/') || path.startsWith('/api/')) && !atLeast(context, minimumRole(context.request.method, route))) {
      const denied = json({ error: DENIED }, 403);
      await watch(context)?.finish(403);
      return denied;
    }
    return logged(context, next);
  }
  if (PROBE.test(path)) record(context, 'probe', { detail: path });

  // Hanya pembukaan halaman yang dialihkan ke login; program lain mendapat JSON.
  if (path.startsWith('/api/') || !['GET', 'HEAD'].includes(context.request.method)) {
    return new Response(JSON.stringify({ error: 'Login aplikasi diperlukan', appLogin: true }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return context.redirect('/login');
}
