/**
 * Kunci host SSH, seperti ~/.ssh/known_hosts. Diperiksa sebelum password
 * dikirim, supaya server palsu di tengah jalan tidak pernah menerimanya.
 *
 * Mode database: sidik jari disimpan di tabel host_keys.
 * Mode browser : browser yang menyimpan dan mengirimkannya saat login.
 */
import { createHash } from 'node:crypto';
import { storageMode } from './config';
import { getDb } from './db';

export class HostKeyError extends Error {
  code: 'host_key_unknown' | 'host_key_changed';
  constructor(public fingerprint: string, public previous?: string) {
    super(previous
      ? 'Kunci host SSH server ini berubah. Password tidak dikirim. Login SSH ulang di ServerDeck untuk memeriksa sidik jarinya.'
      : 'Kunci host SSH server ini belum dikenal.');
    this.code = previous ? 'host_key_changed' : 'host_key_unknown';
  }
}

const address = (host: string, port: number) => `${host.trim().toLowerCase()}:${port}`;

export const fingerprintOf = (key: Buffer) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

function known(host: string, port: number): string | undefined {
  if (storageMode() !== 'database') return undefined;
  return (getDb().prepare('SELECT fingerprint FROM host_keys WHERE address = ?').get(address(host, port)) as { fingerprint: string } | undefined)?.fingerprint;
}

function remember(host: string, port: number, fingerprint: string) {
  if (storageMode() !== 'database') return;
  getDb().prepare('INSERT INTO host_keys (address, fingerprint, created_at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET fingerprint = excluded.fingerprint, created_at = excluded.created_at')
    .run(address(host, port), fingerprint, Date.now());
}

/**
 * Pemeriksa untuk satu koneksi. `approved` adalah sidik jari yang disetujui
 * pengguna. `trustFirst` untuk tugas latar belakang (monitoring, MCP) atas
 * koneksi yang disimpan sebelum fitur ini ada: kunci pertama dicatat, dan
 * perubahan sesudahnya tetap ditolak.
 */
export function hostKeyGuard(host: string, port: number, options: { approved?: string; trustFirst?: boolean }) {
  const guard = {
    error: null as HostKeyError | null,
    verify(key: Buffer): boolean {
      const fingerprint = fingerprintOf(key);
      const saved = known(host, port);
      if (saved === fingerprint) return true;
      if (options.approved === fingerprint || (!saved && !options.approved && options.trustFirst)) {
        remember(host, port, fingerprint);
        return true;
      }
      guard.error = new HostKeyError(fingerprint, saved ?? options.approved);
      return false;
    },
  };
  return guard;
}
