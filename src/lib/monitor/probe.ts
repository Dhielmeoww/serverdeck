/**
 * Pengambilan metrik tanpa agen: satu skrip POSIX sh lewat SSH, hanya membaca
 * /proc, df, dan docker CLI. Modul ini murni (skrip + parser), tanpa I/O.
 */

export interface ContainerState {
  name: string;
  status: string;
  exitCode: number;
  oomKilled: boolean;
  /** Restart policy: hanya container yang memang harus hidup terus yang dipantau. */
  restart: string;
  restartCount: number;
  health: string;
  image: string;
}

export interface ContainerUsage {
  name: string;
  /** Persen dari satu core, seperti `docker stats`. */
  cpu: number;
  /** Persen dari batas memori container (atau RAM server bila tanpa batas). */
  mem: number;
  memUsage: string;
}

export interface Disk {
  mount: string;
  used: number;
  size: number;
  percent: number;
}

export interface Snapshot {
  at: number;
  cpu: number;
  mem: number;
  memUsed: number;
  memTotal: number;
  swapUsed: number;
  load1: number;
  cores: number;
  uptime: number;
  disks: Disk[];
  /** null = docker tidak ada / tidak bisa diakses: aturan container dilewati. */
  containers: ContainerState[] | null;
  /** Hanya terisi pada pemeriksaan lengkap (docker stats relatif mahal). */
  usage: ContainerUsage[] | null;
}

const DOCKER = `D=""
if docker version >/dev/null 2>&1; then D="docker"
elif sudo -n docker version >/dev/null 2>&1; then D="sudo -n docker"; fi`;

const INSPECT_FORMAT =
  '{{.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.HostConfig.RestartPolicy.Name}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.Config.Image}}';

export function probeScript(withUsage: boolean): string {
  return `export LC_ALL=C PATH="$PATH:/usr/local/bin:/usr/sbin:/sbin"
[ -r /proc/stat ] || { echo "@@unsupported"; exit 0; }
echo "@@cpu"; head -n1 /proc/stat; sleep 2; head -n1 /proc/stat
echo "@@mem"; grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo
echo "@@load"; cat /proc/loadavg; grep -c '^processor' /proc/cpuinfo; cat /proc/uptime
echo "@@disk"; df -PkT 2>/dev/null || df -Pk
${DOCKER}
if [ -n "$D" ]; then
  echo "@@docker"
  IDS=$($D ps -aq)
  [ -z "$IDS" ] || $D inspect --format '${INSPECT_FORMAT}' $IDS 2>/dev/null
${withUsage ? `  echo "@@usage"
  $D stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemPerc}}|{{.MemUsage}}' 2>/dev/null` : ''}
fi
echo "@@end"`;
}

const PSEUDO = /^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|ramfs|udev|iso9660|autofs|fuse\..*|nsfs|none|shm)$/;

function parseDisks(lines: string[]): Disk[] {
  const hasType = /\bType\b/.test(lines[0] || '');
  const seen = new Set<string>();
  const disks: Disk[] = [];
  for (const line of lines.slice(1)) {
    const c = line.trim().split(/\s+/);
    if (c.length < (hasType ? 7 : 6)) continue;
    const o = hasType ? 2 : 1;
    const size = Number(c[o]) * 1024;
    const used = Number(c[o + 1]) * 1024;
    const available = Number(c[o + 2]) * 1024;
    const mount = c.slice(o + 4).join(' ');
    if (!size || PSEUDO.test(c[0]) || (hasType && PSEUDO.test(c[1])) || /^\/(boot|snap|etc)(\/|$)/.test(mount)) continue;
    if (seen.has(c[0])) continue;
    seen.add(c[0]);
    // Sama dengan kolom Use% di df: blok cadangan root tidak dihitung tersedia.
    disks.push({ mount, used, size, percent: used + available ? (used / (used + available)) * 100 : 0 });
  }
  return disks;
}

const num = (v: string | undefined) => {
  const n = parseFloat(String(v ?? '').replace('%', ''));
  return Number.isFinite(n) ? n : 0;
};

export class ProbeError extends Error {
  constructor(message: string, public code: 'unsupported' | 'incomplete') {
    super(message);
  }
}

export function parseProbe(stdout: string, at = Date.now()): Snapshot {
  if (stdout.includes('@@unsupported')) throw new ProbeError('Monitoring hanya mendukung server Linux.', 'unsupported');
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const mark = line.match(/^@@(\w+)$/);
    if (mark) sections.set(mark[1], (current = []));
    else if (current && line.trim()) current.push(line);
  }
  const cpuLines = (sections.get('cpu') ?? []).filter((l) => l.startsWith('cpu'));
  if (cpuLines.length < 2 || !sections.has('end')) {
    throw new ProbeError('Data metrik dari server tidak lengkap.', 'incomplete');
  }

  // user nice system idle iowait irq softirq steal (guest sudah termasuk di user)
  const [a, b] = cpuLines.map((l) => l.trim().split(/\s+/).slice(1, 9).map(Number));
  const delta = b.map((v, i) => Math.max(0, v - (a[i] ?? 0)));
  const total = delta.reduce((s, v) => s + v, 0);
  const idle = (delta[3] ?? 0) + (delta[4] ?? 0);

  const mem: Record<string, number> = {};
  for (const l of sections.get('mem') ?? []) {
    const m = l.match(/^(\w+):\s+(\d+)/);
    if (m) mem[m[1]] = Number(m[2]) * 1024;
  }
  const available = mem.MemAvailable ?? (mem.MemFree ?? 0) + (mem.Buffers ?? 0) + (mem.Cached ?? 0);
  const memTotal = mem.MemTotal ?? 0;
  const [loadLine, cores, uptime] = sections.get('load') ?? [];

  return {
    at,
    cpu: total ? ((total - idle) / total) * 100 : 0,
    mem: memTotal ? ((memTotal - available) / memTotal) * 100 : 0,
    memUsed: memTotal - available,
    memTotal,
    swapUsed: (mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0),
    load1: num(loadLine?.split(' ')[0]),
    cores: num(cores) || 1,
    uptime: num(uptime?.split(' ')[0]),
    disks: parseDisks(sections.get('disk') ?? []),
    containers: sections.has('docker')
      ? sections.get('docker')!.map((l) => {
          const [name, status, exit, oom, restart, count, health, image] = l.split('|');
          return {
            name: name.replace(/^\//, ''), status, exitCode: num(exit), oomKilled: oom === 'true',
            restart: restart || 'no', restartCount: num(count), health: health || '', image: image || '',
          };
        })
      : null,
    usage: sections.has('usage')
      ? sections.get('usage')!.map((l) => {
          const [name, cpu, memPct, memUsage] = l.split('|');
          return { name, cpu: num(cpu), mem: num(memPct), memUsage: (memUsage || '').split('/')[0].trim() };
        })
      : null,
  };
}

// ---------- Bukti penyebab ----------

/**
 * Dijalankan sekali saat alert terpicu: proses terberat saat ini beserta asalnya
 * (container atau service systemd) dan container terberat. Hanya nama proses,
 * tanpa argumen, karena argumen bisa memuat password.
 */
export function evidenceScript(sortBy: 'cpu' | 'mem'): string {
  const field = sortBy === 'cpu' ? 9 : 10;
  return `export LC_ALL=C PATH="$PATH:/usr/local/bin"
echo "@@procs"
{ top -b -n2 -d1 2>/dev/null | awk '/^top -/{n++} n==2 && $1 ~ /^[0-9]+$/ {print $1, $9, $10, $12}'; } | sort -k${field === 9 ? 2 : 3} -rn | head -n 5 | while read -r pid cpu mem name; do
  unit=$(sed -n 's/.*\\/\\([^/]*\\)$/\\1/p' "/proc/$pid/cgroup" 2>/dev/null | head -n1)
  echo "$name|$cpu|$mem|$unit"
done
${DOCKER}
if [ -n "$D" ]; then
  echo "@@names"; $D ps --no-trunc --format '{{.ID}}|{{.Names}}'
  echo "@@usage"; $D stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemPerc}}|{{.MemUsage}}' 2>/dev/null
fi
echo "@@end"`;
}

export interface Evidence {
  processes: { name: string; cpu: number; mem: number; origin: string }[];
  containers: ContainerUsage[];
}

export function parseEvidence(stdout: string, sortBy: 'cpu' | 'mem'): Evidence {
  const part = (name: string) => {
    const lines = stdout.split(/\r?\n/);
    const from = lines.indexOf(`@@${name}`);
    if (from < 0) return [];
    const rest = lines.slice(from + 1);
    const to = rest.findIndex((l) => l.startsWith('@@'));
    return rest.slice(0, to < 0 ? undefined : to).filter((l) => l.trim());
  };
  const names = new Map(part('names').map((l) => l.split('|') as [string, string]));
  const origin = (unit: string) => {
    const id = unit.match(/([0-9a-f]{64})/)?.[1];
    if (id) return `container ${names.get(id) ?? id.slice(0, 12)}`;
    return /\.service$/.test(unit) ? unit : '';
  };
  return {
    processes: part('procs').map((l) => {
      const [name, cpu, mem, unit = ''] = l.split('|');
      return { name, cpu: num(cpu), mem: num(mem), origin: origin(unit) };
    }).filter((p) => p.cpu > 0 || p.mem > 0),
    containers: part('usage')
      .map((l) => {
        const [name, cpu, mem, usage] = l.split('|');
        return { name, cpu: num(cpu), mem: num(mem), memUsage: (usage || '').split('/')[0].trim() };
      })
      .sort((a, b) => b[sortBy] - a[sortBy])
      .slice(0, 5),
  };
}

export function logScript(container: string): string {
  const name = `'${container.replace(/'/g, `'\\''`)}'`;
  return `${DOCKER}
[ -n "$D" ] && $D logs --tail 300 ${name} 2>&1 | grep -iE 'error|panic|fatal|timeout|exception|killed|refused' | tail -n 6 | cut -c1-220`;
}

/** Log bisa memuat data pribadi: samarkan sebelum dikirim ke luar server. */
export function redact(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi, (m) => `${m.slice(0, m.indexOf('://') + 3)}[disamarkan]@`)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, '$1 [disamarkan]')
    .replace(/((?:password|passwd|pwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1[disamarkan]')
    .replace(/\+?\d[\d-]{8,}\d/g, (m) => (/^\d{4}-\d{2}-\d{2}$/.test(m) ? m : '[angka]'));
}
