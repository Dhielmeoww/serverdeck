import type { APIRoute } from 'astro';
import { clearAppCookie } from '../../../lib/app-auth';
import { record } from '../../../lib/security-log';
import { SSHManager } from '../../../lib/ssh-session';
import { clearLegacySessionCookie } from '../../../lib/auth-cookie';

export const prerender = false;

/** Keluar dari aplikasi sekaligus menutup semua sesi SSH yang dibuka login ini. */
export const POST: APIRoute = async (context) => {
  const { appUser, loginId } = context.locals;
  if (loginId) SSHManager.closeOwned(loginId);
  clearLegacySessionCookie(context);
  if (appUser) record(context, 'logout', { username: appUser });
  clearAppCookie(context);
  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
