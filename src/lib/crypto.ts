/**
 * Enkripsi data sensitif di database (password SSH, private key, variabel
 * pipeline) dengan AES-256-GCM.
 *
 * Ini enkripsi, bukan hash: password SSH harus bisa dibuka lagi untuk login.
 * Kunci:
 *   1. SECURITY_SECRET dari environment (disarankan: kunci terpisah dari data), atau
 *   2. file DATA_DIR/.secret-key yang dibuat otomatis (kunci ikut di volume yang sama).
 *
 * Mengganti kunci: isi SECURITY_SECRET baru dan SECURITY_SECRET_OLD dengan nilai
 * lama; data dienkripsi ulang saat start. Pindah dari file ke environment otomatis.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, env } from './config';

let cachedKey: Buffer | null = null;
let cachedSource: 'env' | 'file' | null = null;

const derive = (secret: string) => createHash('sha256').update(`serverdeck:data:${secret}`).digest();
const keyFile = () => join(dataDir(), '.secret-key');

/** Kunci sebelumnya, hanya dipakai untuk mengenkripsi ulang data lama. */
function oldKeys(): Buffer[] {
  if (!env('SECURITY_SECRET')) return [];
  const old = env('SECURITY_SECRET_OLD');
  return [...(old ? [derive(old)] : []), ...(existsSync(keyFile()) ? [derive(readFileSync(keyFile(), 'utf8').trim())] : [])];
}

export const hasOldKeys = () => oldKeys().length > 0;

/** Nilai yang dienkripsi dengan kunci sekarang, atau null bila tidak perlu / tidak bisa. */
export function reencrypt(value: string): string | null {
  if (open(value, getKey()) !== null) return null;
  for (const key of oldKeys()) {
    const plain = open(value, key);
    if (plain !== null) return encrypt(plain);
  }
  return null;
}

export function keySource(): 'env' | 'file' {
  getKey();
  return cachedSource!;
}

function getKey(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = env('SECURITY_SECRET');
  if (secret) {
    cachedKey = derive(secret);
    cachedSource = 'env';
    return cachedKey;
  }

  const dir = dataDir();
  const file = keyFile();
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  cachedKey = derive(readFileSync(file, 'utf8').trim());
  cachedSource = 'file';
  return cachedKey;
}

/** Format: v1:<iv>:<tag>:<ciphertext>, semuanya base64. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

/** null bila kuncinya tidak cocok. */
function open(value: string, key: Buffer): string | null {
  const [version, iv, tag, data] = value.split(':');
  if (version !== 'v1' || !iv || !tag || data === undefined) throw new Error('Format data terenkripsi tidak dikenal');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function decrypt(value: string): string {
  const plain = open(value, getKey());
  if (plain === null) throw new Error('Tidak bisa membuka data terenkripsi. SECURITY_SECRET berubah sejak data disimpan?');
  return plain;
}
