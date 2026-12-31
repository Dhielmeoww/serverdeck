/** Lokasi dan pemilik jaringan sebuah IP dari database lokal. Tidak ada IP yang dikirim ke layanan lain. */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Reader } from 'mmdb-lib';
import { isLocalIp } from './client-ip';

export interface IpInfo { country: string | null; network: string | null; local: boolean }

const require = createRequire(import.meta.url);
const readers = new Map<string, Reader<any> | null>();

function lookup(file: string, ip: string): any {
  if (!readers.has(file)) {
    try {
      readers.set(file, new Reader<any>(readFileSync(require.resolve(file))));
    } catch (err: any) {
      // Lokasi hanya pelengkap: log keamanan tetap berjalan tanpanya.
      console.error('[security] database lokasi tidak bisa dibaca:', err?.message);
      readers.set(file, null);
    }
  }
  try {
    return readers.get(file)?.get(ip) ?? null;
  } catch {
    return null;
  }
}

export function ipInfo(ip: string): IpInfo {
  if (isLocalIp(ip)) return { country: null, network: null, local: true };
  return {
    country: lookup('@ip-location-db/dbip-country-mmdb/dbip-country.mmdb', ip)?.country_code ?? null,
    network: lookup('@ip-location-db/asn-mmdb/asn.mmdb', ip)?.autonomous_system_organization ?? null,
    local: false,
  };
}
