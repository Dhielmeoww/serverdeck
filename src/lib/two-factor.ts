/** Verifikasi dua langkah untuk login web. Disimpan terenkripsi di database. */
import { createHash, randomBytes } from 'node:crypto';
import { storageMode } from './config';
import { decrypt, encrypt } from './crypto';
import { getSetting, setSetting } from './db';
import { OWNER } from './users';
import { base32, matchTotp, newTotpSecret } from './totp';

interface Stored {
  secret: string;
  /** Langkah waktu terakhir yang dipakai: satu kode hanya berlaku sekali. */
  lastStep: number;
  /** Hash kode pemulihan yang belum dipakai. */
  recovery: string[];
}

const keyOf = (user: string) => (user === OWNER ? 'totp' : `totp:${user}`);
const SETUP_MS = 10 * 60_000;
const pending = new Map<string, { secret: string; expires: number }>();

const hash = (code: string) => createHash('sha256').update(code).digest('hex');
const clean = (code: string) => code.toUpperCase().replace(/[\s-]/g, '');

function read(user: string): Stored | null {
  if (storageMode() !== 'database') return null;
  const value = getSetting(keyOf(user));
  return value ? JSON.parse(decrypt(value)) : null;
}
const write = (user: string, data: Stored) => setSetting(keyOf(user), encrypt(JSON.stringify(data)));

export const twoFactorEnabled = (user = OWNER) => storageMode() === 'database' && getSetting(keyOf(user)) !== null;
export const recoveryLeft = (user: string) => read(user)?.recovery.length ?? 0;

export function beginSetup(user: string): string {
  const secret = newTotpSecret();
  pending.set(user, { secret, expires: Date.now() + SETUP_MS });
  return secret;
}

/** Aktifkan setelah kode pertama terbukti benar. Mengembalikan kode pemulihan, hanya sekali ini terlihat. */
export function finishSetup(user: string, code: string): string[] | null {
  const setup = pending.get(user);
  if (!setup || setup.expires < Date.now()) throw Object.assign(new Error('Penyiapan kedaluwarsa. Mulai lagi.'), { status: 400 });
  const step = matchTotp(setup.secret, clean(code));
  if (step === null) return null;
  const codes = Array.from({ length: 8 }, () => base32(randomBytes(10)).slice(0, 12));
  write(user, { secret: setup.secret, lastStep: step, recovery: codes.map(hash) });
  pending.delete(user);
  return codes.map((c) => c.match(/.{4}/g)!.join('-'));
}

/** Periksa kode authenticator atau kode pemulihan. Keduanya hanya berlaku sekali. */
export function checkSecondFactor(user: string, input: string): boolean {
  const data = read(user);
  if (!data) return false;
  const code = clean(input);
  const step = matchTotp(data.secret, code, data.lastStep);
  if (step !== null) {
    write(user, { ...data, lastStep: step });
    return true;
  }
  const used = hash(code);
  if (!data.recovery.includes(used)) return false;
  write(user, { ...data, recovery: data.recovery.filter((r) => r !== used) });
  return true;
}

export const disableTwoFactor = (user: string) => setSetting(keyOf(user), null);
