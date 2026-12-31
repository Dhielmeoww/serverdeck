/**
 * Penjadwal monitoring. Berjalan di proses ServerDeck, terpisah dari sesi SSH
 * tab browser: memakai koneksi tersimpan dan satu koneksi SSH tetap per server.
 */
import { Client, type ConnectConfig } from 'ssh2';
import { storageMode } from '../config';
import { getConnectionSecret } from '../db';
import { hostKeyGuard } from '../host-keys';
import { send, type Notification } from './notify';
import { evidenceScript, logScript, parseEvidence, parseProbe, ProbeError, probeScript, redact, type Snapshot } from './probe';
import { advance, CRITICAL, evaluate, RULE_LABEL, type AlertState, type Baseline, type Condition, type RuleId } from './rules';
import * as store from './store';

/** `docker stats` membebani dockerd, jadi hanya dijalankan tiap 5 menit. */
const USAGE_EVERY_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 45_000;
const MAX_OUTPUT = 1024 * 1024;
/** Login yang ditolak tidak diulang tiap menit, supaya tidak memicu fail2ban. */
const AUTH_RETRY_MS = 5 * 60_000;
/** Container yang dihapus dianggap disengaja setelah sehari. */
const GONE_FORGET_MS = 24 * 3600_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Remote {
  private client: Client | null = null;

  constructor(private connectionId: string) {}

  private connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client);
    const secret = getConnectionSecret(this.connectionId);
    if (!secret) throw Object.assign(new Error('Koneksi tersimpan tidak ditemukan.'), { config: true });
    if (!secret.password && !secret.privateKey) {
      throw Object.assign(new Error('Password atau private key koneksi ini tidak tersimpan. Login ulang dengan "Simpan koneksi" agar bisa dipantau.'), { config: true });
    }
    return new Promise((resolve, reject) => {
      const client = new Client();
      const guard = hostKeyGuard(secret.host, secret.port, { trustFirst: true });
      const drop = () => {
        if (this.client === client) this.client = null;
      };
      client.on('ready', () => resolve((this.client = client)));
      client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => secret.password ?? '')));
      client.on('error', (err) => {
        drop();
        client.end();
        reject(guard.error ?? err);
      });
      client.on('close', () => {
        drop();
        reject(new Error('Koneksi SSH ditutup server.'));
      });
      const options: ConnectConfig = {
        host: secret.host, port: secret.port, username: secret.username,
        readyTimeout: 20_000, keepaliveInterval: 15_000, keepaliveCountMax: 3,
        hostVerifier: (key: Buffer) => guard.verify(key),
      };
      if (secret.privateKey) Object.assign(options, { privateKey: secret.privateKey, passphrase: secret.passphrase });
      else Object.assign(options, { password: secret.password, tryKeyboard: true });
      // Private key rusak melempar error langsung, bukan lewat event.
      client.connect(options);
    });
  }

  async exec(command: string): Promise<string> {
    const client = await this.connect();
    return new Promise((resolve, reject) => {
      // Server yang hang tetap menerima TCP: putuskan supaya percobaan berikutnya bersih.
      const timer = setTimeout(() => {
        this.close();
        reject(new Error(`Server tidak merespons dalam ${COMMAND_TIMEOUT_MS / 1000} detik.`));
      }, COMMAND_TIMEOUT_MS);
      const done = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      client.exec(command, (err, stream) => {
        if (err) return done(() => { this.close(); reject(err); });
        let out = '';
        stream.on('data', (d: Buffer) => {
          if (out.length < MAX_OUTPUT) out += d.toString('utf8');
        });
        stream.stderr.resume();
        stream.on('close', () => done(() => resolve(out)));
        stream.on('error', (e: Error) => done(() => reject(e)));
        stream.end();
      });
    });
  }

  close() {
    this.client?.end();
    this.client = null;
  }
}

export interface TargetStatus {
  state: 'pending' | 'ok' | 'down' | 'error';
  error: string | null;
  checkedAt: number | null;
}

const keyOf = (rule: string, subject: string) => `${rule}\0${subject}`;

class Watcher {
  status: TargetStatus = { state: 'pending', error: null, checkedAt: null };
  private remote: Remote;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private running: Promise<void> | null = null;
  private states = new Map<string, AlertState>();
  private baseline: Baseline;
  private lastUsage = 0;
  private lastSnapshot: Snapshot | null;
  private authFailedAt = 0;

  constructor(private id: string) {
    this.remote = new Remote(id);
    const target = store.getTarget(id);
    this.baseline = new Map(Object.entries(target?.baseline ?? {}));
    this.lastSnapshot = target?.snapshot ?? null;
    // Insiden yang masih terbuka sebelum ServerDeck di-restart dilanjutkan, bukan dikirim ulang.
    for (const i of store.openIncidents(id)) {
      this.states.set(keyOf(i.rule, i.subject), { firing: true, breachedSince: i.startedAt, okCount: 0, lastNotified: i.notifiedAt });
    }
    this.schedule(500 + Math.random() * 4000);
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), ms);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.remote.close();
  }

  /** Kredensial koneksi mungkin berubah: sambung ulang dengan yang baru. */
  reset() {
    this.authFailedAt = 0;
    this.remote.close();
  }

  dismiss(rule: string, subject: string) {
    this.states.delete(keyOf(rule, subject));
    if (rule === 'container') this.baseline.delete(subject);
  }

  /** Pemeriksaan yang sedang berjalan dipakai bersama, tidak pernah dobel. */
  check(): Promise<void> {
    this.running ??= this.tick()
      .catch((err) => console.error(`[monitor ${this.id}]`, err?.message || err))
      .finally(() => {
        this.running = null;
        const target = this.stopped ? null : store.getTarget(this.id);
        if (target?.enabled) this.schedule(target.config.intervalSec * 1000);
      });
    return this.running;
  }

  private async tick() {
    const target = store.getTarget(this.id);
    if (!target?.enabled || this.stopped) return;
    if (Date.now() - this.authFailedAt < AUTH_RETRY_MS) {
      // Tetap majukan keadaan "tidak terjangkau" tanpa mencoba login lagi.
      return this.apply(target, [this.unreachable(this.status.error || 'login ditolak')], null);
    }

    const withUsage = Date.now() - this.lastUsage >= USAGE_EVERY_MS;
    let snapshot: Snapshot;
    try {
      snapshot = parseProbe(await this.probe(withUsage));
    } catch (err: any) {
      const now = Date.now();
      if (err?.config || err instanceof ProbeError) {
        // Masalah konfigurasi, bukan server mati: tampilkan saja, jangan kirim alert.
        this.status = { state: 'error', error: err.message, checkedAt: now };
        return;
      }
      if (err?.level === 'client-authentication') this.authFailedAt = now;
      const reason = err?.level === 'client-authentication' ? 'Login SSH ditolak (password atau key berubah?)' : String(err?.message || err);
      this.status = { state: 'down', error: reason, checkedAt: now };
      return this.apply(target, [this.unreachable(reason)], null);
    }
    if (this.stopped) return;

    if (snapshot.usage) this.lastUsage = snapshot.at;
    const conditions = evaluate(snapshot, target.config, this.baseline);
    // Pemakaian container terakhir tetap ditampilkan di antara pemeriksaan lengkap.
    this.lastSnapshot = { ...snapshot, usage: snapshot.usage ?? this.lastSnapshot?.usage ?? null };
    this.status = { state: 'ok', error: null, checkedAt: snapshot.at };
    store.saveSnapshot(this.id, this.lastSnapshot, Object.fromEntries(this.baseline));
    await this.apply(target, [{ rule: 'unreachable', subject: '', breached: false, value: null, message: 'Server kembali terjangkau' }, ...conditions], snapshot);
  }

  /** Koneksi tetap bisa terputus diam-diam (server reboot, NAT): coba sekali lagi. */
  private async probe(withUsage: boolean): Promise<string> {
    const attempt = async () => {
      const out = await this.remote.exec(probeScript(withUsage));
      if (!/^@@(end|unsupported)\r?$/m.test(out)) throw new Error('Koneksi terputus saat mengambil metrik.');
      return out;
    };
    try {
      return await attempt();
    } catch (err: any) {
      if (err?.config || err?.level === 'client-authentication') throw err;
      this.remote.close();
      await wait(3000);
      return attempt();
    }
  }

  private unreachable(reason: string): Condition {
    return { rule: 'unreachable', subject: '', breached: true, value: null, message: `Server tidak bisa diperiksa lewat SSH: ${reason}` };
  }

  private async apply(target: store.TargetRow, conditions: Condition[], snapshot: Snapshot | null) {
    // Objek yang hilang dari hasil (disk dilepas, container diabaikan) tidak boleh
    // meninggalkan alert menggantung. Hanya bila datanya memang diambil kali ini.
    if (snapshot) {
      const seen = new Set(conditions.map((c) => keyOf(c.rule, c.subject)));
      for (const [key, state] of this.states) {
        const [rule, subject] = key.split('\0') as [RuleId, string];
        const measured = rule === 'container' ? snapshot.containers : rule.startsWith('container') ? snapshot.usage : true;
        if (state.firing && !seen.has(key) && measured) {
          conditions.push({ rule, subject, breached: false, value: null, message: `${RULE_LABEL[rule]}: ${subject} tidak lagi dipantau` });
        }
      }
    }

    for (const c of conditions) {
      const key = keyOf(c.rule, c.subject);
      const rule = target.config.rules[c.rule];
      const state = this.states.get(key) ?? { breachedSince: null, okCount: 0, firing: false, lastNotified: 0 };
      const now = Date.now();

      // Aturan dimatikan pengguna, atau container dihapus lebih dari sehari: tutup diam-diam.
      if (state.firing && (!rule.enabled || (c.gone && now - (state.breachedSince ?? now) > GONE_FORGET_MS))) {
        store.resolveIncident(this.id, c.rule, c.subject);
        this.dismiss(c.rule, c.subject);
        continue;
      }

      const breached = c.breached && rule.enabled;
      const since = state.breachedSince;
      const transition = advance(state, breached, now, rule.forMin, target.config.repeatMin);
      if (state.breachedSince || state.firing) this.states.set(key, state);
      else this.states.delete(key);
      if (!transition) continue;

      const base = { critical: CRITICAL.has(c.rule), server: target.label, title: c.subject ? `${RULE_LABEL[c.rule]}: ${c.subject}` : RULE_LABEL[c.rule], message: c.message };
      if (transition === 'resolve') {
        store.resolveIncident(this.id, c.rule, c.subject);
        if (target.config.sendResolved) await broadcast({ ...base, kind: 'resolve', details: [], durationMs: since ? now - since : undefined });
        continue;
      }

      const { details, log } = snapshot ? await this.investigate(c, snapshot, target.config.includeLogs) : { details: [], log: null };
      if (transition === 'fire') {
        store.openIncident(this.id, { rule: c.rule, subject: c.subject, critical: base.critical, message: c.message, details, log, startedAt: state.breachedSince ?? now });
      }
      const delivered = await broadcast({ ...base, kind: transition, details, log: log ?? undefined, durationMs: transition === 'repeat' && since ? now - since : undefined });
      // Semua channel gagal: coba lagi pada pemeriksaan berikutnya, bukan 2 jam lagi.
      if (!delivered) state.lastNotified = 0;
      if (transition === 'repeat' || !delivered) store.touchIncident(this.id, c.rule, c.subject, c.message, state.lastNotified);
    }
  }

  /** Cari penyebab saat kejadian. Gagal di sini tidak boleh menahan notifikasi. */
  private async investigate(c: Condition, s: Snapshot, includeLogs: boolean): Promise<{ details: string[]; log: string | null }> {
    const details: string[] = [];
    let container = c.rule.startsWith('container') && !c.gone ? c.subject : '';
    try {
      if (['cpu', 'mem', 'containerCpu', 'containerMem'].includes(c.rule)) {
        const by = c.rule === 'cpu' || c.rule === 'containerCpu' ? 'cpu' : 'mem';
        const e = parseEvidence(await this.remote.exec(evidenceScript(by)), by);
        const top = e.processes[0];
        if (top && !container) {
          const where = top.origin.startsWith('container ') ? `di ${top.origin}` : `di luar Docker${top.origin ? `, ${top.origin}` : ''}`;
          details.push(`Kemungkinan penyebab: proses ${top.name} (${where}), ${top.cpu.toFixed(0)}% CPU dan ${top.mem.toFixed(0)}% RAM`);
          if (top.origin.startsWith('container ')) container = top.origin.slice('container '.length);
        }
        for (const p of e.processes.slice(1, 3)) details.push(`Proses ${p.name}${p.origin ? ` (${p.origin})` : ''}: ${p.cpu.toFixed(0)}% CPU, ${p.mem.toFixed(0)}% RAM`);
        for (const u of e.containers.slice(0, 3)) details.push(`Container ${u.name}: ${u.cpu.toFixed(0)}% CPU, ${u.memUsage}`);
      }
      if (c.rule === 'mem' && s.swapUsed > 0) details.push(`Swap terpakai ${(s.swapUsed / 1024 ** 3).toFixed(1)} GB`);
      if (c.rule === 'disk') details.push('Buka halaman Storage untuk melihat folder yang memenuhi disk');
      if (includeLogs && container) {
        const log = redact(await this.remote.exec(logScript(container))).trim();
        if (log) return { details, log };
      }
    } catch (err: any) {
      details.push(`Rincian penyebab tidak bisa diambil: ${String(err?.message || err).slice(0, 120)}`);
    }
    return { details, log: null };
  }
}

/** Kirim ke semua channel aktif. false hanya bila ada channel tetapi semuanya gagal. */
export async function broadcast(n: Notification): Promise<boolean> {
  let channels: store.Channel[];
  try {
    channels = store.activeChannels();
  } catch (err: any) {
    console.error('[monitor] channel notifikasi tidak bisa dibaca:', err?.message);
    return false;
  }
  const results = await Promise.all(channels.map((ch) => deliver(ch, n)));
  return !channels.length || results.some((error) => !error);
}

async function deliver(ch: store.Channel, n: Notification): Promise<string | null> {
  try {
    await send(ch.type, ch.config, n);
    store.recordDelivery(ch.id, null);
    return null;
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 300);
    store.recordDelivery(ch.id, message);
    return message;
  }
}

export async function testChannel(id: string) {
  const ch = store.getChannel(id);
  if (!ch) throw Object.assign(new Error('Channel tidak ditemukan.'), { status: 404 });
  const error = await deliver(ch, {
    kind: 'test', critical: false, server: 'ServerDeck', title: 'Tes notifikasi ServerDeck',
    message: 'Channel ini akan menerima alert dari server yang dipantau.', details: [],
  });
  if (error) throw Object.assign(new Error(error), { status: 502 });
}

// ---------- Siklus hidup ----------

interface Runtime { watchers: Map<string, Watcher>; prune: NodeJS.Timeout }
// Di globalThis: saat dev, HMR memuat ulang modul ini dan penjadwal lama harus dihentikan.
const holder = globalThis as typeof globalThis & { __serverdeckMonitor?: Runtime };

export function startMonitor() {
  const old = holder.__serverdeckMonitor;
  if (old) {
    clearInterval(old.prune);
    for (const w of old.watchers.values()) w.stop();
    holder.__serverdeckMonitor = undefined;
  }
  if (storageMode() !== 'database') return;
  const safePrune = () => {
    try {
      store.prune();
    } catch (err: any) {
      console.error('[monitor] pembersihan riwayat gagal:', err?.message);
    }
  };
  const timer = setInterval(safePrune, 3600_000);
  timer.unref();
  holder.__serverdeckMonitor = { watchers: new Map(), prune: timer };
  try {
    syncMonitor();
  } catch (err: any) {
    // Database rusak tidak boleh menghalangi aplikasi menyala.
    console.error('[monitor] tidak bisa dimulai:', err?.message || err);
  }
}

/** Samakan pengawas yang berjalan dengan isi database. */
export function syncMonitor() {
  const rt = holder.__serverdeckMonitor;
  if (!rt) return;
  const active = new Set(store.listTargets().filter((t) => t.enabled).map((t) => t.id));
  for (const [id, w] of rt.watchers) {
    if (active.has(id)) continue;
    w.stop();
    rt.watchers.delete(id);
  }
  for (const id of active) if (!rt.watchers.has(id)) rt.watchers.set(id, new Watcher(id));
}

const watcher = (id: string) => holder.__serverdeckMonitor?.watchers.get(id);

export const targetStatus = (id: string): TargetStatus => watcher(id)?.status ?? { state: 'pending', error: null, checkedAt: null };

export async function checkNow(id: string) {
  watcher(id)?.reset();
  await watcher(id)?.check();
}

export function dismissIncident(id: string, rule: string, subject: string) {
  watcher(id)?.dismiss(rule, subject);
  store.resolveIncident(id, rule, subject);
}
