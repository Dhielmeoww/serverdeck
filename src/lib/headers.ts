/** Header keamanan untuk semua respons. */
import { createHash } from 'node:crypto';
import type { APIContext } from 'astro';
import { isSecureRequest } from './app-auth';

const SCRIPT = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;

/**
 * Hanya skrip milik ServerDeck yang boleh berjalan: file dari server ini dan
 * skrip inline yang memang ada di HTML buatan server (dikenali dari hash-nya).
 * Halaman server tidak memuat data pengguna, jadi HTML yang disisipkan lewat
 * nama file, log, atau impor tidak pernah ikut di-hash.
 */
function contentPolicy(html: string): string {
  const hashes = new Set<string>();
  for (const [, code] of html.matchAll(SCRIPT)) if (code) hashes.add(`'sha256-${createHash('sha256').update(code).digest('base64')}'`);
  return [
    "default-src 'self'",
    `script-src 'self' ${[...hashes].join(' ')}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export async function secureHeaders(context: APIContext, res: Response): Promise<Response> {
  const h = res.headers;
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'DENY');
  h.set('Referrer-Policy', 'same-origin');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (isSecureRequest(context)) h.set('Strict-Transport-Security', 'max-age=31536000');
  if (context.url.pathname.startsWith('/api/') && !h.has('Cache-Control')) h.set('Cache-Control', 'no-store');
  // Server dev Vite butuh skrip dan websocket tambahan.
  if (!import.meta.env.DEV && h.get('content-type')?.includes('text/html')) {
    h.set('Content-Security-Policy', contentPolicy(await res.clone().text()));
    h.set('Cache-Control', 'no-store');
  }
  return res;
}
