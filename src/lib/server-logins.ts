/**
 * Percobaan masuk ke server itu sendiri, dibaca dari log SSH dan sudo miliknya
 * (journald, atau /var/log bila tidak ada). Hanya membaca, tidak memasang apa pun.
 */
import { isIP } from 'node:net';
import { ipInfo, type IpInfo } from './geoip';
import { redact } from './monitor/probe';
import { SSHManager } from './ssh-session';

export type LoginKind = 'ok' | 'failed' | 'sudo' | 'sudo_failed';
export interface LoginEvent extends IpInfo { kind: LoginKind; at: number; count: number; user: string; ip: string; detail: string }

const MAX_LINES = 20_000;
const MAX_EVENTS = 300;
/** Gagal sebanyak ini sebelum berhasil dianggap mencurigakan. */
const GUESSES = 5;
const MERGE_MS = 10 * 60_000;

function script(days: number): string {
  return `export LC_ALL=C
S=""; if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then S="sudo -n"; fi
T=""; command -v timeout >/dev/null 2>&1 && T="timeout 25"
P='(sshd|sshd-session|sudo)(\\[[0-9]+\\])?: .*(Failed|Accepted|Invalid user|invalid user|authenticating user|COMMAND=|incorrect password|NOT in sudoers|not allowed)'
echo "@@now $(date +%s) $(date +%z)"
echo "@@who"; who 2>/dev/null | head -n 50
L=""; SRC=""; DENY=""
if command -v journalctl >/dev/null 2>&1; then
  L=$($S $T journalctl -q --no-pager -o short-unix --since "${days} days ago" -t sshd -t sshd-session -t sudo 2>/dev/null | grep -aE "$P" | tail -n ${MAX_LINES} | cut -c1-400)
  SRC=journalctl
  if [ -z "$S" ] && [ "$(id -u)" != 0 ] && ! id -nG | grep -qwE 'adm|systemd-journal|wheel' && ! printf '%s' "$L" | grep -q 'sshd'; then DENY=1; fi
fi
if [ -z "$L" ] || [ -n "$DENY" ]; then
  for B in /var/log/auth.log /var/log/secure /var/log/messages; do
    $S test -e "$B" || continue
    if ! $S test -r "$B"; then DENY=1; continue; fi
    F=$($S find /var/log -maxdepth 1 -name "\${B##*/}*" -mtime -$((${days} + 7)) 2>/dev/null | sort -r)
    [ -n "$F" ] || F=$B
    L=$(for f in $F; do case $f in *.gz) $S $T gzip -dc "$f";; *) $S $T cat "$f";; esac; done 2>/dev/null | grep -aE "$P" | tail -n ${MAX_LINES} | cut -c1-400)
    SRC=$B; DENY=""
    break
  done
fi
echo "@@source $SRC"
echo "@@denied $DENY"
echo "@@log"
printf '%s\\n' "$L"
echo "@@end"`;
}

const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec';

/** Waktu di awal baris: detik unix (journalctl), ISO, atau "Dec 31 12:50:26" tanpa tahun dalam zona waktu server. */
function readTime(line: string, now: number, offsetMs: number): [at: number, rest: string] | null {
  let m = line.match(/^(\d{9,11})(?:\.\d+)?\s+(.*)$/);
  if (m) return [Number(m[1]) * 1000, m[2]];
  m = line.match(/^(\d{4}-\d{2}-\d{2}T\S+)\s+(.*)$/);
  if (m) return Number.isNaN(Date.parse(m[1])) ? null : [Date.parse(m[1]), m[2]];
  m = line.match(/^([A-Z][a-z]{2})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2})\s+(.*)$/);
  const month = m ? MONTHS.indexOf(m[1]) / 3 : -1;
  if (!m || month < 0 || month % 1) return null;
  const at = (year: number) => Date.UTC(year, month, Number(m![2]), Number(m![3]), Number(m![4]), Number(m![5])) - offsetMs;
  const year = new Date(now + offsetMs).getUTCFullYear();
  return [at(year) > now + 86_400_000 ? at(year - 1) : at(year), m[6]];
}

interface Raw { kind: LoginKind; at: number; count: number; user: string; ip: string; detail: string }

/**
 * Username dikirim penyerang dan bisa berisi teks seperti " from 1.2.3.4". Karena itu
 * alamat selalu diambil dari akhir baris, bagian yang ditulis sshd sendiri.
 */
export function parseLog(lines: string[], now: number, offsetMs: number): Raw[] {
  const events: Raw[] = [];
  /** Koneksi yang putus sebelum sempat mencoba password: dihitung sekali bila tidak ada catatan lain. */
  const silent = new Map<string, Raw>();
  const seen = new Set<string>();
  for (const line of lines) {
    const time = readTime(line, now, offsetMs);
    const m = time?.[1].match(/^(?:\S+\s+){0,2}?(sshd|sshd-session|sudo)(?:\[\d+\])?:\s+(.*)$/);
    if (!time || !m) continue;
    const at = time[0];
    if (m[1] === 'sudo') {
      const s = m[2].match(/^\s*(\S+) : (.*)$/);
      if (!s) continue;
      const command = redact(s[2].match(/COMMAND=(.*)$/)?.[1] ?? '').slice(0, 200);
      const bad = /^(\d+ incorrect password|user NOT in sudoers|command not allowed|a password is required)/.test(s[2]);
      // Tanpa terminal berarti dijalankan program (termasuk ServerDeck), bukan orang.
      if (!/TTY=(pts|tty)/.test(s[2])) continue;
      events.push({ kind: bad ? 'sudo_failed' : 'sudo', at, count: 1, user: s[1], ip: '', detail: command });
      continue;
    }
    const repeated = m[2].match(/^message repeated (\d+) times: \[ (.*?)\]?$/);
    const text = repeated ? repeated[2] : m[2];
    const count = repeated ? Math.min(1000, Number(repeated[1])) : 1;
    let e = text.match(/^(Accepted|Failed) (\S+) for (invalid user )?(.*) from (\S+) port (\d+)(?: ssh2.*)?$/);
    if (e) {
      if (e[2] === 'none' || !isIP(e[5])) continue;
      seen.add(`${e[5]} ${e[6]}`);
      events.push({ kind: e[1] === 'Accepted' ? 'ok' : 'failed', at, count, user: e[4], ip: e[5], detail: e[2].split('/')[0] });
      continue;
    }
    e = text.match(/^()()()Invalid user (.*) from (\S+) port (\d+)$/)
      ?? text.match(/^()()()(?:Connection (?:closed|reset) by|Disconnected from) (?:invalid|authenticating) user (.*) (\S+) port (\d+)(?: \[preauth\])?$/);
    if (e && isIP(e[5])) silent.set(`${e[5]} ${e[6]}`, { kind: 'failed', at, count: 1, user: e[4], ip: e[5], detail: '' });
  }
  for (const [key, e] of silent) if (!seen.has(key)) events.push(e);
  return events.sort((a, b) => b.at - a.at);
}

function merge(events: Raw[]): Raw[] {
  const out: Raw[] = [];
  const open = new Map<string, Raw>();
  for (const e of events) {
    const key = [e.kind, e.ip, e.user, e.detail].join('\0');
    const last = open.get(key);
    // Urutannya dari yang terbaru: `at` tetap waktu terakhir.
    if (last && last.at - e.at < MERGE_MS) last.count += e.count;
    else {
      const copy = { ...e };
      open.set(key, copy);
      out.push(copy);
    }
  }
  return out;
}

export async function serverLogins(sessionId: string, days: number, filter: string) {
  if (SSHManager.getSession(sessionId)?.platform === 'windows') throw Object.assign(new Error('Log login server baru didukung untuk Linux.'), { status: 400 });
  const res = await SSHManager.execCommand(sessionId, script(days), 60_000, undefined, 12 * 1024 * 1024);
  const out = res.stdout;
  const head = out.match(/^@@now (\d+) ([+-])(\d{2})(\d{2})$/m);
  if (!head || !out.includes('\n@@end')) throw new Error('Log server tidak bisa dibaca.');
  const now = Number(head[1]) * 1000;
  const offset = (Number(head[3]) * 60 + Number(head[4])) * 60_000 * (head[2] === '-' ? -1 : 1);
  const lines = out.slice(out.indexOf('\n@@log\n') + 7, out.lastIndexOf('\n@@end')).split('\n').filter(Boolean);
  const all = parseLog(lines, now, offset).filter((e) => e.at >= now - days * 86_400_000);

  const sources = new Map<string, { ip: string; attempts: number; lastAt: number; users: Set<string>; success: boolean }>();
  const sum = (kind: LoginKind) => all.reduce((n, e) => n + (e.kind === kind ? e.count : 0), 0);
  for (const e of all) if (e.kind === 'failed') {
    const s = sources.get(e.ip) ?? { ip: e.ip, attempts: 0, lastAt: e.at, users: new Set<string>(), success: false };
    s.attempts += e.count;
    if (s.users.size < 5) s.users.add(e.user.slice(0, 40));
    sources.set(e.ip, s);
  }
  // Menebak berkali-kali lalu berhasil dalam sehari: tanda paling penting di halaman ini.
  for (const [ip, s] of sources) {
    if (s.attempts < GUESSES) continue;
    const from = all.filter((e) => e.ip === ip);
    s.success = from.some((ok) => ok.kind === 'ok'
      && from.reduce((n, e) => n + (e.kind === 'failed' && e.at <= ok.at && e.at > ok.at - 86_400_000 ? e.count : 0), 0) >= GUESSES);
  }

  const wanted: Record<string, LoginKind[]> = { bad: ['failed', 'sudo_failed'], ok: ['ok'], sudo: ['sudo', 'sudo_failed'] };
  const kinds = Object.hasOwn(wanted, filter) ? wanted[filter] : null;
  const events = merge(kinds ? all.filter((e) => kinds.includes(e.kind)) : all);
  const sessions = out.slice(out.indexOf('\n@@who\n') + 7, out.indexOf('\n@@source')).split('\n').map((l) => {
    const m = l.match(/^(\S+)\s+(pts\/\d+|tty\S*|:\d+)\s+(.*?)(?:\s+\((.+)\))?$/);
    return m && { user: m[1], tty: m[2], since: m[3].trim(), from: m[4] ?? '' };
  }).filter((s) => s !== null);

  return {
    source: out.match(/^@@source (.*)$/m)?.[1] ?? '',
    restricted: /^@@denied 1$/m.test(out),
    truncated: lines.length >= MAX_LINES,
    totals: { ok: sum('ok'), failed: sum('failed'), sources: sources.size, sudoFailed: sum('sudo_failed') },
    attackers: [...sources.values()].sort((a, b) => Number(b.success) - Number(a.success) || b.attempts - a.attempts).slice(0, 10)
      .map((s) => ({ ...s, users: [...s.users], ...ipInfo(s.ip) })),
    events: events.slice(0, MAX_EVENTS).map((e): LoginEvent => ({ ...e, user: e.user.slice(0, 80), ...(e.ip ? ipInfo(e.ip) : { country: null, network: null, local: false }) })),
    more: events.length > MAX_EVENTS,
    raw: lines.slice(-200).reverse().map(redact),
    sessions,
  };
}
