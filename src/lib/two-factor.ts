/** Verifikasi dua langkah untuk login web. Disimpan terenkripsi di database. */
import { createHash, randomBytes } from 'node:crypto';
import { storageMode } from './config';
import { decrypt, encrypt } from './crypto';
import { getSetting, setSetting } from './db';
import { base32, matchTotp, newTotpSecret } from './totp';

interface Stored {
  secret: string;
  /** Langkah waktu terakhir yang dipakai: satu kode hanya berlaku sekali. */
  lastStep: number;
  /** Hash kode pemulihan yang belum dipakai. */
  recovery: string[];
}

const KEY = 'totp';
const SETUP_MS = 10 * 60_000;
let pending: { secret: string; expires: number } | null = null;

const hash = (code: string) => createHash('sha256').update(code).digest('hex');
const clean = (code: string) => code.toUpperCase().replace(/[\s-]/g, '');

function read(): Stored | null {
  if (storageMode() !== 'database') return null;
  const value = getSetting(KEY);
  return value ? JSON.parse(decrypt(value)) : null;
}
const write = (data: Stored) => setSetting(KEY, encrypt(JSON.stringify(data)));

export const twoFactorEnabled = () => storageMode() === 'database' && getSetting(KEY) !== null;
export const recoveryLeft = () => read()?.recovery.length ?? 0;

export function beginSetup(): string {
  pending = { secret: newTotpSecret(), expires: Date.now() + SETUP_MS };
  return pending.secret;
}

/** Aktifkan setelah kode pertama terbukti benar. Mengembalikan kode pemulihan, hanya sekali ini terlihat. */
export function finishSetup(code: string): string[] | null {
  if (!pending || pending.expires < Date.now()) throw Object.assign(new Error('Penyiapan kedaluwarsa. Mulai lagi.'), { status: 400 });
  const step = matchTotp(pending.secret, clean(code));
  if (step === null) return null;
  const codes = Array.from({ length: 8 }, () => base32(randomBytes(10)).slice(0, 12));
  write({ secret: pending.secret, lastStep: step, recovery: codes.map(hash) });
  pending = null;
  return codes.map((c) => c.match(/.{4}/g)!.join('-'));
}

/** Periksa kode authenticator atau kode pemulihan. Keduanya hanya berlaku sekali. */
export function checkSecondFactor(input: string): boolean {
  const data = read();
  if (!data) return false;
  const code = clean(input);
  const step = matchTotp(data.secret, code, data.lastStep);
  if (step !== null) {
    write({ ...data, lastStep: step });
    return true;
  }
  const used = hash(code);
  if (!data.recovery.includes(used)) return false;
  write({ ...data, recovery: data.recovery.filter((r) => r !== used) });
  return true;
}

export const disableTwoFactor = () => setSetting(KEY, null);
