/** Alamat IP pengunjung, juga di balik reverse proxy. */
import { BlockList, isIP } from 'node:net';
import type { APIContext } from 'astro';

const LOCAL = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const) LOCAL.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) LOCAL.addSubnet(net, bits, 'ipv6');

/** Jaringan lokal, VPN, atau alamat internal Docker. */
export const isLocalIp = (ip: string) => isIP(ip) > 0 && LOCAL.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

const clean = (raw: string) => {
  const ip = raw.trim().replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/^::ffff:(?=\d+\.)/i, '').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
  return isIP(ip) ? ip : '';
};

/** Jumlah proxy di depan ServerDeck: TRUST_PROXY=true berarti satu. */
function trustedHops(): number {
  const value = (process.env.TRUST_PROXY ?? '').trim().toLowerCase();
  if (['true', 'yes', 'on'].includes(value)) return 1;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 5 ? n : 0;
}

const peerOf = (context: Pick<APIContext, 'clientAddress'>) => clean(context.clientAddress || '') || 'unknown';
const forwarded = (request: Request) => (request.headers.get('x-forwarded-for') ?? '').split(',').map(clean);

/**
 * X-Forwarded-For bisa ditulis siapa saja, jadi hanya dipakai bila TRUST_PROXY
 * diisi dan penghubungnya memang dari jaringan lokal. Yang dibaca adalah entri
 * dari kanan, yang ditambahkan proxy sendiri; sisanya bisa karangan pengunjung.
 */
export function clientIp(context: Pick<APIContext, 'clientAddress' | 'request'>): string {
  const peer = peerOf(context);
  const hops = trustedHops();
  return (hops && isLocalIp(peer) && forwarded(context.request).at(-hops)) || peer;
}

/** Ada proxy di depan, tetapi alamat asli pengunjung belum bisa dibaca. */
export const proxyHidesIp = (context: Pick<APIContext, 'clientAddress' | 'request'>): boolean =>
  isLocalIp(peerOf(context)) && ['x-forwarded-for', 'x-forwarded-proto', 'x-real-ip'].some((h) => context.request.headers.has(h))
  && !(trustedHops() && forwarded(context.request).at(-trustedHops()));

/** Satu pelanggan IPv6 menguasai seluruh /64, jadi jatah percobaan dihitung per /64. */
export function ipBucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return `${full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
