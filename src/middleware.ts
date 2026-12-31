import { defineMiddleware } from 'astro:middleware';
import { APP_COOKIE, loginEnabled, verifyToken } from './lib/app-auth';
import { startMonitor } from './lib/monitor/engine';

// Pemantauan berjalan di latar belakang selama proses hidup, tanpa perlu tab browser terbuka.
startMonitor();

// Boleh diakses tanpa login aplikasi.
// /mcp memeriksa token Bearer miliknya sendiri (src/pages/mcp.ts).
// Logout publik: hanya menghapus cookie milik pemanggil, tetap berguna saat login sudah kedaluwarsa.
const PUBLIC_PATHS = new Set(['/login', '/api/app-auth/login', '/api/app-auth/logout', '/api/health', '/mcp']);

/**
 * Gerbang login aplikasi. Aktif hanya bila SECURITY_ENABLELOGIN=true; saat
 * aktif, semua halaman dan API (termasuk login SSH) butuh cookie yang valid.
 */
export const onRequest = defineMiddleware(async (context, next) => {
  const path = context.url.pathname;

  if (!loginEnabled()) {
    if (path === '/login') return context.redirect('/');
    return next();
  }

  if (path.startsWith('/_astro/') || path === '/favicon.ico') return next();

  // Klien MCP mencari server OAuth di sini saat tokennya ditolak. Jawab 404, bukan
  // halaman login, supaya pesan yang tampil adalah "token tidak valid".
  if (path.startsWith('/.well-known/')) {
    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  }

  const user = verifyToken(context.cookies.get(APP_COOKIE)?.value);
  context.locals.appUser = user ?? undefined;

  if (PUBLIC_PATHS.has(path)) {
    if (path === '/login' && user) return context.redirect('/');
    return next();
  }

  if (user) return next();

  // Hanya pembukaan halaman yang dialihkan ke login; program lain mendapat JSON.
  if (path.startsWith('/api/') || !['GET', 'HEAD'].includes(context.request.method)) {
    return new Response(JSON.stringify({ error: 'Login aplikasi diperlukan', appLogin: true }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return context.redirect('/login');
});
