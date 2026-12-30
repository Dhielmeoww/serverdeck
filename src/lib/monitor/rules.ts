/**
 * Aturan alert dan mesin keadaannya. Murni: snapshot masuk, transisi keluar.
 *
 * Sebuah kondisi baru menjadi alert bila bertahan selama `forMin` menit, supaya
 * lonjakan sesaat tidak memicu notifikasi, dan baru dianggap pulih setelah dua
 * pemeriksaan normal berturut-turut.
 */
import type { ContainerState, Snapshot } from './probe';

export type RuleId = 'cpu' | 'mem' | 'disk' | 'unreachable' | 'container' | 'containerCpu' | 'containerMem';

export interface RuleConfig {
  enabled: boolean;
  /** Persen; tidak dipakai oleh `unreachable` dan `container`. */
  threshold: number;
  forMin: number;
}

export interface MonitorConfig {
  intervalSec: number;
  repeatMin: number;
  sendResolved: boolean;
  /** Sertakan cuplikan log error container di notifikasi (disamarkan). */
  includeLogs: boolean;
  /** Pola nama container yang diabaikan; * sebagai wildcard. */
  ignore: string[];
  rules: Record<RuleId, RuleConfig>;
}

export const RULE_LABEL: Record<RuleId, string> = {
  cpu: 'CPU tinggi',
  mem: 'RAM tinggi',
  disk: 'Disk hampir penuh',
  unreachable: 'Server tidak terjangkau',
  container: 'Container bermasalah',
  containerCpu: 'CPU container tinggi',
  containerMem: 'Memori container hampir habis',
};

export const CRITICAL: ReadonlySet<RuleId> = new Set<RuleId>(['mem', 'unreachable', 'container', 'containerMem']);

export const DEFAULT_CONFIG: MonitorConfig = {
  intervalSec: 60,
  repeatMin: 120,
  sendResolved: true,
  includeLogs: false,
  ignore: [],
  rules: {
    cpu: { enabled: true, threshold: 85, forMin: 5 },
    mem: { enabled: true, threshold: 90, forMin: 5 },
    disk: { enabled: true, threshold: 85, forMin: 10 },
    unreachable: { enabled: true, threshold: 0, forMin: 2 },
    container: { enabled: true, threshold: 0, forMin: 1 },
    containerCpu: { enabled: true, threshold: 80, forMin: 5 },
    containerMem: { enabled: true, threshold: 90, forMin: 2 },
  },
};

const clamp = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Number(v);
  return v !== null && v !== '' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Lengkapi dan batasi konfigurasi dari browser / database. */
export function normalizeConfig(input: any): MonitorConfig {
  const d = DEFAULT_CONFIG;
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  const rules = {} as MonitorConfig['rules'];
  for (const id of Object.keys(d.rules) as RuleId[]) {
    const r = input?.rules?.[id];
    rules[id] = {
      enabled: bool(r?.enabled, d.rules[id].enabled),
      threshold: clamp(r?.threshold, d.rules[id].threshold ? 1 : 0, id === 'containerCpu' ? 6400 : 100, d.rules[id].threshold),
      forMin: clamp(r?.forMin, 0, 1440, d.rules[id].forMin),
    };
  }
  return {
    intervalSec: clamp(input?.intervalSec, 30, 3600, d.intervalSec),
    repeatMin: clamp(input?.repeatMin, 5, 10080, d.repeatMin),
    sendResolved: bool(input?.sendResolved, d.sendResolved),
    includeLogs: bool(input?.includeLogs, d.includeLogs),
    ignore: (Array.isArray(input?.ignore) ? input.ignore : []).map((x: unknown) => String(x).trim().slice(0, 128)).filter(Boolean).slice(0, 100),
    rules,
  };
}

export function isIgnored(name: string, patterns: string[]): boolean {
  return patterns.some((p) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name));
}

export interface Condition {
  rule: RuleId;
  /** Mount atau nama container; kosong untuk aturan tingkat server. */
  subject: string;
  breached: boolean;
  value: number | null;
  message: string;
  /** Container sudah dihapus, bukan sekadar berhenti. */
  gone?: boolean;
}

const round = (n: number) => Math.round(n);

function containerProblem(c: ContainerState, previousRestarts: number | undefined): string {
  if (c.status !== 'running') {
    const why = c.oomKilled
      ? ' karena kehabisan memori (OOM)'
      : c.exitCode === 137
        ? ' secara paksa (SIGKILL), sering kali karena kehabisan memori'
        : '';
    if (c.status === 'restarting') return `terus restart${why} (exit ${c.exitCode})`;
    return c.status === 'paused' ? 'sedang di-pause' : `berhenti${why} (exit ${c.exitCode})`;
  }
  if (previousRestarts !== undefined && c.restartCount > previousRestarts) return `restart berulang (${c.restartCount} kali)`;
  if (c.health === 'unhealthy') return 'berjalan tetapi healthcheck gagal (unhealthy)';
  return '';
}

/** Ingatan antar pemeriksaan: container yang pernah berjalan dan jumlah restart-nya. */
export type Baseline = Map<string, number>;

export function evaluate(s: Snapshot, config: MonitorConfig, baseline: Baseline): Condition[] {
  const out: Condition[] = [];
  const { rules } = config;
  const check = (rule: RuleId, subject: string, value: number, message: string) =>
    out.push({ rule, subject, value, message, breached: rules[rule].enabled && value > rules[rule].threshold });

  check('cpu', '', s.cpu, `CPU ${round(s.cpu)}% (load ${s.load1.toFixed(2)}, ${s.cores} core)`);
  check('mem', '', s.mem, `RAM ${round(s.mem)}% terpakai`);
  for (const d of s.disks) check('disk', d.mount, d.percent, `Disk ${d.mount} ${round(d.percent)}% terpakai`);

  if (s.containers) {
    const present = new Set<string>();
    for (const c of s.containers) {
      present.add(c.name);
      const known = baseline.get(c.name);
      // Job sekali jalan (tanpa restart policy) dan container yang memang sudah
      // berhenti sebelum dipantau bukan masalah.
      if (isIgnored(c.name, config.ignore) || c.restart === 'no' || (known === undefined && c.status !== 'running' && c.status !== 'restarting')) continue;
      const problem = containerProblem(c, known);
      baseline.set(c.name, c.restartCount);
      out.push({
        rule: 'container', subject: c.name, value: null, breached: rules.container.enabled && problem !== '',
        message: `Container ${c.name} ${problem || 'berjalan normal'}`,
      });
    }
    for (const name of baseline.keys()) {
      if (present.has(name)) continue;
      if (isIgnored(name, config.ignore)) baseline.delete(name);
      else out.push({ rule: 'container', subject: name, value: null, gone: true, breached: rules.container.enabled, message: `Container ${name} tidak ada lagi di server` });
    }
  }
  for (const u of s.usage ?? []) {
    if (isIgnored(u.name, config.ignore)) continue;
    check('containerCpu', u.name, u.cpu, `Container ${u.name} memakai ${round(u.cpu)}% CPU (100% = satu core)`);
    check('containerMem', u.name, u.mem, `Container ${u.name} memakai ${round(u.mem)}% batas memorinya (${u.memUsage})`);
  }
  return out;
}

export interface AlertState {
  breachedSince: number | null;
  okCount: number;
  firing: boolean;
  lastNotified: number;
}

export type Transition = 'fire' | 'repeat' | 'resolve' | null;

/** Majukan keadaan satu kondisi. `state` diubah langsung. */
export function advance(state: AlertState, breached: boolean, now: number, forMin: number, repeatMin: number): Transition {
  if (breached) {
    state.okCount = 0;
    state.breachedSince ??= now;
    if (!state.firing) {
      if (now - state.breachedSince < forMin * 60_000) return null;
      state.firing = true;
      state.lastNotified = now;
      return 'fire';
    }
    if (now - state.lastNotified >= repeatMin * 60_000) {
      state.lastNotified = now;
      return 'repeat';
    }
    return null;
  }
  if (!state.firing) {
    state.breachedSince = null;
    return null;
  }
  if (++state.okCount < 2) return null;
  state.firing = false;
  state.breachedSince = null;
  state.okCount = 0;
  return 'resolve';
}
