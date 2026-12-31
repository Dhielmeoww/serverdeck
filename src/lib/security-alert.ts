/** Alert keamanan ke Telegram dan Discord, lewat channel yang sama dengan monitoring. */
import type { APIContext } from 'astro';
import { loginPolicy } from './app-auth';
import { clientIp } from './client-ip';
import { storageMode } from './config';
import { ipInfo } from './geoip';
import { broadcast } from './monitor/engine';
import { attackers, totals } from './security-log';

type Request = Pick<APIContext, 'clientAddress' | 'request'>;

const HOUR = 3600_000;
const ATTACK_TOTAL = 20;
const QUIET_MS = 30 * 60_000;
let attackSentAt = 0;

const country = new Intl.DisplayNames('id', { type: 'region' });
export function place(ip: string): string {
  const i = ipInfo(ip);
  return i.local ? 'jaringan lokal' : [i.country && country.of(i.country), i.network].filter(Boolean).join(', ') || 'lokasi tidak diketahui';
}

function push(title: string, message: string, details: string[], critical = true) {
  if (storageMode() !== 'database') return;
  // Tidak ditunggu: Telegram yang lambat tidak boleh menahan login.
  void broadcast({ kind: 'fire', critical, server: 'ServerDeck', title, message, details })
    .catch((err) => console.error('[security] alert tidak terkirim:', err?.message));
}

/** Dipanggil setiap login gagal: satu IP baru terkunci, atau banyak IP mencoba sedikit-sedikit. */
export function alertAttack(locked: boolean) {
  const now = Date.now();
  if (storageMode() !== 'database' || !loginPolicy().alertAttack || now - attackSentAt < QUIET_MS) return;
  try {
    const { failed, blocked, sources } = totals(now - HOUR);
    if (!locked && failed < ATTACK_TOTAL) return;
    attackSentAt = now;
    push('Percobaan masuk ke ServerDeck', `${failed + blocked} percobaan login gagal dari ${sources} alamat IP dalam 1 jam terakhir.`,
      attackers(now - HOUR, 5).map((a) => `${a.ip} (${place(a.ip)}): ${a.attempts} kali`));
  } catch (err: any) {
    console.error('[security] alert gagal dibuat:', err?.message);
  }
}

const who = (context: Request) => {
  const ip = clientIp(context);
  return [`IP: ${ip} (${place(ip)})`, `Browser: ${(context.request.headers.get('user-agent') ?? 'tidak diketahui').slice(0, 140)}`];
};

export function alertNewDevice(context: Request, username: string) {
  if (storageMode() === 'database' && loginPolicy().alertDevice) push('Login dari perangkat baru', 'Bila ini bukan kamu, segera ganti passwordnya.', [`Akun: ${username}`, ...who(context)], false);
}

const CHANGES = {
  twofa_off: 'Verifikasi dua langkah dimatikan.',
  alerts_off: 'Alert keamanan dimatikan.',
  token_created: 'Token MCP baru dibuat.',
  admin_added: 'Akun admin baru ditambahkan.',
  twofa_reset: 'Verifikasi dua langkah sebuah akun direset.',
};

/** Perubahan yang biasa dilakukan penyusup untuk bertahan. Selalu dikirim. */
export const alertChange = (context: Request, change: keyof typeof CHANGES) => push('Pengaturan keamanan diubah', CHANGES[change], who(context));
