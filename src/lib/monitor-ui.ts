/** Halaman Monitoring: server yang dipantau, grafik, insiden, dan channel notifikasi. */
import { api, confirmAction, escapeHtml, formatBytes, formatRelative, ICON, onView, spinner, svg, toast } from './client';
import type { Snapshot } from './monitor/probe';
import type { MonitorConfig, RuleId } from './monitor/rules';
import type { TargetStatus } from './monitor/engine';
import type { Incident } from './monitor/store';

interface Target { id: string; label: string; enabled: boolean; config: MonitorConfig; snapshot: Snapshot | null; status: TargetStatus; open: number }
interface Overview {
  targets: Target[];
  connections: { id: string; name: string; host: string; username: string; hasSecret: boolean }[];
  channels: { id: string; type: 'telegram' | 'discord'; name: string; enabled: boolean; target: string; lastOkAt: number | null; lastError: string | null }[];
  defaults: MonitorConfig;
}
type Metric = 'cpu' | 'mem' | 'disk';
interface History { from: number; to: number; bucket: number; samples: { t: number; cpu: number; mem: number; disk: number }[] }

const REFRESH_MS = 30_000;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const root = document.querySelector<HTMLElement>('[data-view-panel="monitor"]')!;

let data: Overview | null = null;
let selected = '';
let hours = 24;
let history: History | null = null;
let timer: number | undefined;

const RULES: { id: RuleId; label: string; unit: string }[] = [
  { id: 'cpu', label: 'CPU server', unit: '%' },
  { id: 'mem', label: 'RAM server', unit: '%' },
  { id: 'disk', label: 'Disk', unit: '%' },
  { id: 'containerCpu', label: 'CPU container', unit: '% core' },
  { id: 'containerMem', label: 'Memori container', unit: '%' },
  { id: 'container', label: 'Container berhenti / unhealthy', unit: '' },
  { id: 'unreachable', label: 'Server tidak terjangkau', unit: '' },
];

const maxDisk = (s: Snapshot) => [...s.disks].sort((a, b) => b.percent - a.percent)[0];
const clock = (t: number) => new Date(t).toLocaleString(document.documentElement.lang, hours > 24 ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });

// ---------- Kartu server ----------

function badge(t: Target) {
  const make = (tone: string, icon: string, text: string) => `<span class="badge badge-${tone} shrink-0">${svg(icon, 'size-3', 2.4)}${text}</span>`;
  if (!t.enabled) return make('slate', ICON.pauseBars, 'Dijeda');
  if (t.status.state === 'down') return make('red', ICON.x, 'Tidak terjangkau');
  if (t.status.state === 'error') return make('amber', ICON.alert, 'Perlu diperbaiki');
  if (t.open) return make('red', ICON.alert, `${t.open} masalah`);
  if (t.status.state === 'pending') return make('slate', ICON.clock, 'Memeriksa…');
  return make('green', ICON.check, 'Normal');
}

function meter(label: string, value: number, limit: number) {
  const over = value > limit;
  return `<div>
    <div class="flex justify-between text-[11.5px]"><span class="text-slate-500">${label}</span><span class="font-semibold tabular-nums ${over ? 'text-red-700' : 'text-slate-800'}">${Math.round(value)}%</span></div>
    <div class="mt-1 h-1.5 overflow-hidden rounded-full ${over ? 'bg-red-100' : 'bg-brand-100'}" role="meter" aria-label="${label}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(value)}">
      <div class="h-full rounded-full" style="width:${Math.min(100, value).toFixed(1)}%;background:${over ? '#d03b3b' : 'var(--color-chart)'}"></div>
    </div></div>`;
}

function renderTargets() {
  if (!data!.targets.length) {
    $('mo-targets').innerHTML = `
      <div class="card col-span-full flex flex-col items-center px-6 py-12 text-center">
        <span class="mb-3 inline-flex size-12 items-center justify-center rounded-full bg-brand-50 text-brand-600">${svg(ICON.activity, 'size-6')}</span>
        <p class="text-[15px] font-semibold text-slate-900">Belum ada server yang dipantau</p>
        <p class="mt-1 max-w-lg text-[13px] leading-relaxed text-slate-500">CPU, RAM, disk, dan container diperiksa tiap menit lewat SSH. Tidak ada yang dipasang di server. Saat ada masalah, notifikasi menyertakan proses atau container yang paling mungkin menjadi penyebabnya.</p>
      </div>`;
    return;
  }
  $('mo-targets').innerHTML = data!.targets.map((t) => {
    const s = t.snapshot;
    const disk = s && maxDisk(s);
    const running = s?.containers?.filter((c) => c.status === 'running').length;
    return `
      <button type="button" data-select="${escapeHtml(t.id)}" aria-pressed="${t.id === selected}" class="card p-4 text-left transition hover:border-slate-300 ${t.id === selected ? 'border-brand-500 ring-2 ring-brand-100' : ''}">
        <span class="flex items-start justify-between gap-3">
          <span class="min-w-0 truncate text-[13.5px] font-semibold text-slate-900">${escapeHtml(t.label)}</span>${badge(t)}
        </span>
        ${s ? `<span class="mt-4 grid grid-cols-3 gap-4">${meter('CPU', s.cpu, t.config.rules.cpu.threshold)}${meter('RAM', s.mem, t.config.rules.mem.threshold)}${meter('Disk', disk?.percent ?? 0, t.config.rules.disk.threshold)}</span>` : ''}
        <span class="mt-3 block truncate text-[12px] text-slate-400">${t.status.error ? `<span class="text-red-600">${escapeHtml(t.status.error)}</span>` : `${running === undefined ? 'Docker tidak terbaca' : `${running} container berjalan`}${s ? ` · ${formatRelative(s.at)}` : ''}`}</span>
      </button>`;
  }).join('');
}

// ---------- Grafik ----------

const W = 300;
const H = 90;

/** Satu seri per grafik. Garis terputus di tempat yang tidak ada datanya. */
function chart(metric: Metric, title: string, limit: number, h: History) {
  const x = (t: number) => ((t - h.from) / (h.to - h.from)) * W;
  const y = (v: number) => H - (Math.min(100, v) / 100) * H;
  let path = '';
  let previous = 0;
  for (const s of h.samples) {
    const gap = !previous || s.t - previous > Math.max(h.bucket * 2.5, 5 * 60_000);
    path += `${gap ? 'M' : 'L'}${x(s.t).toFixed(2)},${y(s[metric]).toFixed(2)}`;
    previous = s.t;
  }
  const peak = h.samples.length ? Math.max(...h.samples.map((s) => s[metric])) : null;
  return `
    <div class="card p-4">
      <div class="flex items-baseline justify-between">
        <p class="text-[12.5px] font-medium text-slate-500">${title}</p>
        <p class="text-[12px] text-slate-500">${peak === null ? '' : `puncak <span class="font-semibold text-slate-900">${Math.round(peak)}%</span>`}</p>
      </div>
      <div class="relative mt-3 flex gap-2" data-chart="${metric}">
        <div class="flex h-28 w-7 shrink-0 flex-col justify-between text-right text-[10px] tabular-nums text-slate-400"><span>100%</span><span>50%</span><span>0%</span></div>
        <div class="relative min-w-0 flex-1" data-plot>
          <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="h-28 w-full overflow-visible" role="img" aria-label="${title}, ${hours} jam terakhir${peak === null ? '' : `, puncak ${Math.round(peak)}%`}">
            ${[0, 50, 100].map((v) => `<line x1="0" x2="${W}" y1="${y(v)}" y2="${y(v)}" style="stroke:var(--color-slate-100)" vector-effect="non-scaling-stroke"/>`).join('')}
            <line x1="0" x2="${W}" y1="${y(limit)}" y2="${y(limit)}" style="stroke:var(--color-slate-400)" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>
            <path d="${path}" fill="none" style="stroke:var(--color-chart)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
          </svg>
          <span data-cursor class="pointer-events-none absolute inset-y-0 hidden w-px bg-slate-400"></span>
          <span data-tip class="pointer-events-none absolute -top-7 z-10 hidden -translate-x-1/2 whitespace-nowrap rounded-md bg-slate-900 px-2 py-1 text-[11px] font-medium text-on-accent"></span>
          ${h.samples.length ? '' : '<p class="absolute inset-0 flex items-center justify-center text-[12px] text-slate-400">Belum ada data</p>'}
          <div class="mt-1.5 flex justify-between text-[10.5px] text-slate-400"><span>${clock(h.from)}</span><span>batas alert ${limit}%</span><span>sekarang</span></div>
        </div>
      </div>
    </div>`;
}

/** Kursor bergerak serempak di ketiga grafik, supaya jam yang sama mudah dibandingkan. */
function bindHover(box: HTMLElement, h: History) {
  const charts = [...box.querySelectorAll<HTMLElement>('[data-chart]')];
  const hide = () => charts.forEach((c) => c.querySelectorAll('[data-cursor],[data-tip]').forEach((el) => el.classList.add('hidden')));
  for (const el of charts) {
    const plot = el.querySelector<HTMLElement>('[data-plot]')!;
    plot.addEventListener('pointermove', (e) => {
      if (!h.samples.length) return;
      const r = plot.getBoundingClientRect();
      const t = h.from + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (h.to - h.from);
      const s = h.samples.reduce((best, p) => (Math.abs(p.t - t) < Math.abs(best.t - t) ? p : best));
      const left = `${((s.t - h.from) / (h.to - h.from)) * 100}%`;
      for (const c of charts) {
        const tip = c.querySelector<HTMLElement>('[data-tip]')!;
        const cursor = c.querySelector<HTMLElement>('[data-cursor]')!;
        tip.textContent = `${s[c.dataset.chart as Metric].toFixed(1)}% · ${clock(s.t)}`;
        tip.style.left = cursor.style.left = left;
        tip.classList.remove('hidden');
        cursor.classList.remove('hidden');
      }
    });
    plot.addEventListener('pointerleave', hide);
  }
}

// ---------- Detail ----------

function incidentRow(i: Incident) {
  const open = !i.resolvedAt;
  const tone = open ? (i.critical ? 'red' : 'amber') : 'slate';
  const minutes = Math.max(1, Math.round(((i.resolvedAt ?? Date.now()) - i.startedAt) / 60_000));
  return `
    <details class="group border-b border-slate-100 last:border-0" data-incident="${i.id}">
      <summary class="flex cursor-pointer list-none items-center gap-3 px-4 py-3 hover:bg-slate-50">
        <span class="badge badge-${tone} shrink-0">${svg(open ? ICON.alert : ICON.check, 'size-3', 2.4)}${open ? 'Berlangsung' : 'Pulih'}</span>
        <span class="min-w-0 flex-1 text-[13px] text-slate-800">${escapeHtml(i.message)}</span>
        <span class="hidden shrink-0 text-[12px] text-slate-400 sm:inline">${formatRelative(i.startedAt)} · ${minutes < 60 ? `${minutes} mnt` : `${Math.floor(minutes / 60)}j ${minutes % 60}m`}</span>
        ${svg(ICON.down, 'size-4 shrink-0 text-slate-400 transition group-open:rotate-180')}
      </summary>
      <div class="px-4 pb-4 text-[12.5px] text-slate-600">
        ${i.details.length ? `<ul class="list-disc space-y-1 pl-5">${i.details.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : '<p class="text-slate-400">Tidak ada rincian tambahan.</p>'}
        ${i.log ? `<pre class="mt-3 overflow-x-auto rounded-lg bg-slate-950 p-3 font-mono text-[11.5px] leading-relaxed text-slate-200">${escapeHtml(i.log)}</pre>` : ''}
        ${open ? `<button type="button" data-min="operator" data-act="dismiss" data-rule="${escapeHtml(i.rule)}" data-subject="${escapeHtml(i.subject)}" class="btn-secondary mt-3 h-8">Tutup insiden</button>` : ''}
      </div>
    </details>`;
}

async function loadDetail() {
  const t = data?.targets.find((x) => x.id === selected);
  const box = $('mo-detail');
  if (!t) {
    box.innerHTML = '';
    return;
  }
  let incidents: Incident[];
  try {
    const res = await api<{ history: History; incidents: Incident[] }>(`/api/monitor?target=${encodeURIComponent(t.id)}&hours=${hours}`);
    if (selected !== t.id) return;
    ({ history, incidents } = res);
  } catch (err: any) {
    box.innerHTML = `<div class="card px-4 py-10 text-center text-[13px] text-red-600">${escapeHtml(err.message)}</div>`;
    return;
  }

  const s = t.snapshot;
  const { cpu, mem, disk } = t.config.rules;
  const usage = [...(s?.usage ?? [])].sort((a, b) => b.cpu - a.cpu).slice(0, 8);
  // Penyegaran otomatis tidak boleh menutup insiden yang sedang dibaca.
  const opened = new Set([...box.querySelectorAll<HTMLElement>('details[open]')].map((d) => d.dataset.incident));
  box.innerHTML = `
    <div class="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div class="min-w-0">
        <p class="truncate text-[15px] font-semibold text-slate-900">${escapeHtml(t.label)}</p>
        ${s ? `<p class="text-[12px] text-slate-500">${s.cores} core · RAM ${formatBytes(s.memUsed)} / ${formatBytes(s.memTotal)} · load ${s.load1.toFixed(2)} · hidup ${Math.floor(s.uptime / 86400)} hari</p>` : ''}
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <div class="segmented !grid-cols-4" role="group" aria-label="Rentang waktu">${[1, 6, 24, 168].map((h) => `<button type="button" data-hours="${h}" class="px-3 ${h === hours ? 'is-active' : ''}" aria-pressed="${h === hours}">${h === 168 ? '7 hari' : `${h} jam`}</button>`).join('')}</div>
        <button type="button" data-min="operator" data-act="check" class="icon-btn" title="Periksa sekarang" aria-label="Periksa sekarang" ${t.enabled ? '' : 'disabled'}>${svg(ICON.refresh)}</button>
        <button type="button" data-min="admin" data-act="settings" class="icon-btn" title="Aturan alert" aria-label="Aturan alert">${svg(ICON.settings)}</button>
        <button type="button" data-min="admin" data-act="toggle" class="icon-btn" title="${t.enabled ? 'Jeda' : 'Lanjutkan'} pemantauan" aria-label="${t.enabled ? 'Jeda' : 'Lanjutkan'} pemantauan">${svg(t.enabled ? ICON.pauseBars : ICON.play)}</button>
        <button type="button" data-min="admin" data-act="remove" class="icon-btn hover:bg-red-50 hover:text-red-600" title="Berhenti memantau" aria-label="Berhenti memantau">${svg(ICON.trash)}</button>
      </div>
    </div>
    <div class="mb-4 grid gap-4 lg:grid-cols-3">
      ${chart('cpu', 'CPU', cpu.threshold, history)}${chart('mem', 'RAM', mem.threshold, history)}${chart('disk', 'Disk paling penuh', disk.threshold, history)}
    </div>
    <div class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div class="card self-start overflow-hidden">
        <p class="border-b border-slate-100 px-4 py-3 text-[14px] font-semibold text-slate-900">Insiden</p>
        ${incidents.length ? incidents.map(incidentRow).join('') : '<p class="px-4 py-10 text-center text-[13px] text-slate-400">Belum ada insiden.</p>'}
      </div>
      <div class="card self-start overflow-hidden">
        <p class="border-b border-slate-100 px-4 py-3 text-[14px] font-semibold text-slate-900">Container terberat <span class="font-normal text-slate-400">· tiap 5 menit</span></p>
        ${usage.length
          ? `<table class="w-full table-fixed text-left text-[12.5px]"><thead><tr class="border-b border-slate-100 text-[11px] font-semibold uppercase tracking-wide text-slate-500"><th class="px-4 py-2">Container</th><th class="w-20 px-2 py-2 text-right">CPU</th><th class="w-28 px-4 py-2 text-right">Memori</th></tr></thead><tbody>${usage.map((u) => `
              <tr class="border-b border-slate-50 last:border-0"><td class="truncate px-4 py-2 text-slate-800" title="${escapeHtml(u.name)}">${escapeHtml(u.name)}</td><td class="px-2 py-2 text-right tabular-nums text-slate-600">${u.cpu.toFixed(1)}%</td><td class="px-4 py-2 text-right tabular-nums text-slate-600">${escapeHtml(u.memUsage)}</td></tr>`).join('')}</tbody></table>`
          : '<p class="px-4 py-10 text-center text-[13px] text-slate-400">Belum ada data container.</p>'}
      </div>
    </div>`;
  box.querySelectorAll<HTMLDetailsElement>('details').forEach((d) => (d.open = opened.has(d.dataset.incident)));
  bindHover(box, history);
}

// ---------- Channel ----------

function renderChannels() {
  const list = data!.channels;
  $('mo-channels').innerHTML = list.length
    ? list.map((c) => `
      <div data-channel="${escapeHtml(c.id)}" class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-100 px-4 py-3 last:border-0">
        <div class="min-w-0 flex-1">
          <p class="truncate text-[13px] font-medium text-slate-900">${escapeHtml(c.name)} <span class="badge badge-slate ml-1">${c.type === 'telegram' ? 'Telegram' : 'Discord'}</span></p>
          <p class="truncate text-[12px] ${c.lastError ? 'text-red-600' : 'text-slate-400'}">${escapeHtml(c.lastError || `${c.target}${c.lastOkAt ? ` · terkirim ${formatRelative(c.lastOkAt)}` : ''}`)}</p>
        </div>
        <label class="flex items-center gap-2 text-[12.5px] text-slate-600"><input type="checkbox" data-act="toggle-channel" class="size-4 accent-brand-600" ${c.enabled ? 'checked' : ''} />Aktif</label>
        <button type="button" data-act="test-channel" class="btn-secondary h-8">Kirim tes</button>
        <button type="button" data-act="delete-channel" class="icon-btn hover:bg-red-50 hover:text-red-600" aria-label="Hapus channel" title="Hapus channel">${svg(ICON.trash)}</button>
      </div>`).join('')
    : '<p class="px-4 py-10 text-center text-[13px] text-slate-400">Belum ada channel. Tanpa channel, insiden hanya tercatat di halaman ini.</p>';
}

// ---------- Dialog ----------

let onSubmit: ((form: FormData) => Promise<void>) | null = null;

function openDialog(title: string, body: string, ok: string, submit: (form: FormData) => Promise<void>) {
  $('mo-dialog-title').textContent = title;
  $('mo-dialog-body').innerHTML = body;
  $('mo-dialog-ok').textContent = ok;
  $('mo-dialog-error').classList.add('hidden');
  $('mo-dialog').classList.remove('hidden');
  $('mo-dialog').classList.add('flex');
  onSubmit = submit;
  $('mo-dialog-body').querySelector<HTMLElement>('input,select')?.focus();
}

function closeDialog() {
  $('mo-dialog').classList.remove('flex');
  $('mo-dialog').classList.add('hidden');
  // Isian bisa memuat token: jangan tinggalkan di DOM.
  $('mo-dialog-body').innerHTML = '';
  onSubmit = null;
}

function dialogError(message: string) {
  $('mo-dialog-error').textContent = message;
  $('mo-dialog-error').classList.remove('hidden');
}

const input = (name: string, label: string, attrs = '', hint = '') =>
  `<label class="mb-3 block"><span class="field-label">${label}</span><input name="${name}" class="field-input" ${attrs} />${hint ? `<span class="mt-1 block text-[12px] leading-relaxed text-slate-500">${hint}</span>` : ''}</label>`;

function addTargetDialog() {
  const free = data!.connections.filter((c) => !data!.targets.some((t) => t.id === c.id));
  const usable = free.filter((c) => c.hasSecret);
  if (!usable.length) {
    toast(free.length ? 'Koneksi yang tersisa tidak menyimpan password. Login ulang dengan "Simpan koneksi".' : 'Semua koneksi tersimpan sudah dipantau. Simpan koneksi baru saat login SSH.', 'info', 6000);
    return;
  }
  openDialog('Pantau server', `
    <label class="block"><span class="field-label">Koneksi tersimpan</span>
      <select name="id" class="field-input">${usable.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(`${c.name ? `${c.name} · ` : ''}${c.username}@${c.host}`)}</option>`).join('')}</select></label>
    <p class="mt-3 text-[12.5px] leading-relaxed text-slate-500">Pemeriksaan memakai kredensial koneksi ini dan hanya membaca data. Agar tetap mendapat kabar saat sebuah server mati total, jalankan ServerDeck di server yang berbeda.</p>`,
    'Mulai pantau', async (f) => {
      selected = String(f.get('id'));
      await api('/api/monitor', { action: 'save-target', id: selected });
      toast('Server mulai dipantau', 'success');
    });
}

function settingsDialog(t: Target) {
  const c = t.config;
  openDialog(`Aturan alert: ${t.label}`, `
    <div class="grid grid-cols-[minmax(0,1fr)_84px_84px] items-center gap-x-3 gap-y-2 text-[13px]">
      <span class="text-[11.5px] font-semibold uppercase tracking-wide text-slate-500">Aturan</span><span class="text-[11.5px] font-semibold text-slate-500">Di atas</span><span class="text-[11.5px] font-semibold text-slate-500">Selama (mnt)</span>
      ${RULES.map((r) => `
        <label class="flex items-center gap-2 text-slate-700"><input type="checkbox" name="${r.id}.enabled" class="size-4 shrink-0 accent-brand-600" ${c.rules[r.id].enabled ? 'checked' : ''} />${r.label}${r.unit ? ` <span class="text-slate-400">(${r.unit})</span>` : ''}</label>
        ${r.unit ? `<input type="number" name="${r.id}.threshold" min="1" max="${r.id === 'containerCpu' ? 6400 : 100}" value="${c.rules[r.id].threshold}" class="field-input" aria-label="Batas ${r.label}" />` : '<span></span>'}
        <input type="number" name="${r.id}.forMin" min="0" max="1440" value="${c.rules[r.id].forMin}" class="field-input" aria-label="Durasi ${r.label}" />`).join('')}
    </div>
    <div class="mt-5 grid grid-cols-2 gap-3">
      ${input('intervalSec', 'Periksa tiap (detik)', `type="number" min="30" max="3600" value="${c.intervalSec}"`)}
      ${input('repeatMin', 'Ingatkan lagi tiap (menit)', `type="number" min="5" max="10080" value="${c.repeatMin}"`)}
    </div>
    ${input('ignore', 'Abaikan container', `value="${escapeHtml(c.ignore.join(', '))}" placeholder="mis. tmp-*, worker-lama"`, 'Pisahkan dengan koma, * sebagai wildcard. Container tanpa restart policy selalu diabaikan.')}
    <label class="flex items-start gap-2 text-[13px] text-slate-700"><input type="checkbox" name="sendResolved" class="mt-0.5 size-4 accent-brand-600" ${c.sendResolved ? 'checked' : ''} />Kirim kabar saat masalah sudah pulih</label>
    <label class="mt-2 flex items-start gap-2 text-[13px] text-slate-700"><input type="checkbox" name="includeLogs" class="mt-0.5 size-4 shrink-0 accent-brand-600" ${c.includeLogs ? 'checked' : ''} /><span>Sertakan cuplikan log error container<span class="block text-[12px] text-slate-500">Email, nomor panjang, dan password disamarkan, tetapi log tetap bisa memuat data pribadi lain seperti nama.</span></span></label>`,
    'Simpan', async (f) => {
      const rules = Object.fromEntries(RULES.map((r) => [r.id, { enabled: f.has(`${r.id}.enabled`), threshold: f.get(`${r.id}.threshold`), forMin: f.get(`${r.id}.forMin`) }]));
      await api('/api/monitor', { action: 'save-target', id: t.id, config: {
        rules, intervalSec: f.get('intervalSec'), repeatMin: f.get('repeatMin'), ignore: String(f.get('ignore')).split(','),
        sendResolved: f.has('sendResolved'), includeLogs: f.has('includeLogs'),
      } });
      toast('Aturan alert disimpan', 'success');
    });
}

function channelDialog(type: 'telegram' | 'discord' = 'telegram') {
  const fields = type === 'telegram'
    ? `${input('token', 'Token bot', 'type="password" autocomplete="off" required placeholder="123456789:AA…"', 'Buat bot lewat @BotFather, lalu masukkan bot ke grup tim dan kirim satu pesan di grup itu.')}
       <div class="mb-3"><label class="field-label" for="mo-chat">Chat ID</label>
         <div class="flex gap-2"><input id="mo-chat" name="chatId" class="field-input" required placeholder="-1001234567890" /><button type="button" id="mo-find-chat" class="btn-secondary shrink-0">Cari chat</button></div>
         <div id="mo-chats" class="mt-2 flex flex-wrap gap-2 text-[12px] text-slate-500"></div></div>`
    : input('webhookUrl', 'URL webhook', 'type="password" autocomplete="off" required placeholder="https://discord.com/api/webhooks/…"', 'Di Discord: Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL.');
  openDialog('Tambah channel notifikasi', `
    <div class="segmented mb-4" role="group" aria-label="Jenis channel">${(['telegram', 'discord'] as const).map((x) => `<button type="button" data-channel-type="${x}" class="${x === type ? 'is-active' : ''}" aria-pressed="${x === type}">${x === 'telegram' ? 'Telegram' : 'Discord'}</button>`).join('')}</div>
    ${input('name', 'Nama', `placeholder="mis. Tim infra"`)}${fields}`,
    'Simpan & kirim tes', async (f) => {
      await api('/api/monitor', { action: 'add-channel', type, name: f.get('name'), config: type === 'telegram' ? { token: f.get('token'), chatId: f.get('chatId') } : { webhookUrl: f.get('webhookUrl') } });
      toast('Channel tersimpan dan pesan tes terkirim', 'success');
    });
}

async function findChats() {
  const box = $('mo-chats');
  const token = $('mo-dialog-body').querySelector<HTMLInputElement>('[name=token]')!.value;
  box.innerHTML = spinner('size-4 text-brand-600');
  try {
    const { chats } = await api<{ chats: { id: string; name: string }[] }>('/api/monitor', { action: 'telegram-chats', token });
    box.innerHTML = chats.length
      ? chats.map((c) => `<button type="button" data-chat="${escapeHtml(c.id)}" class="btn-secondary h-8">${escapeHtml(c.name)}</button>`).join('')
      : 'Belum ada pesan untuk bot ini. Kirim satu pesan di grup (mis. /start), lalu cari lagi.';
  } catch (err: any) {
    box.innerHTML = `<span class="text-red-600">${escapeHtml(err.message)}</span>`;
  }
}

// ---------- Muat & event ----------

async function load() {
  window.clearTimeout(timer);
  if (!document.getElementById('mo-content')) return;
  if (!data) $('mo-targets').innerHTML = `<div class="card col-span-full flex items-center justify-center gap-2 py-12 text-[13px] text-slate-500">${spinner('size-4 text-brand-600')}Memuat…</div>`;
  try {
    data = await api<Overview>('/api/monitor');
    if (!data.targets.some((t) => t.id === selected)) selected = data.targets[0]?.id ?? '';
    renderTargets();
    renderChannels();
    await loadDetail();
  } catch (err: any) {
    if (!data) $('mo-targets').innerHTML = `<div class="card col-span-full px-4 py-12 text-center text-[13px] text-red-600">${escapeHtml(err.message)}</div>`;
  }
  schedule();
}

function schedule() {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (root.classList.contains('hidden')) return;
    // Tab di latar belakang tidak perlu menyegarkan data.
    if (document.hidden) schedule();
    else void load();
  }, REFRESH_MS);
}

/** Jalankan aksi, tampilkan kesalahannya, lalu muat ulang. */
async function act(run: () => Promise<unknown>, success = '') {
  try {
    await run();
    if (success) toast(success, 'success');
  } catch (err: any) {
    toast(err.message, 'error', 6000);
  }
  await load();
}

root.addEventListener('click', async (e) => {
  const el = e.target as HTMLElement;
  if (el === $('mo-dialog') || el.closest('#mo-dialog-cancel')) return closeDialog();
  if (el.closest('#mo-add-target')) return data ? addTargetDialog() : undefined;
  if (el.closest('#mo-add-channel')) return channelDialog();
  const type = el.closest<HTMLElement>('[data-channel-type]')?.dataset.channelType;
  if (type) return channelDialog(type as 'telegram' | 'discord');
  if (el.closest('#mo-find-chat')) return findChats();
  const chat = el.closest<HTMLElement>('[data-chat]')?.dataset.chat;
  if (chat) return void ($<HTMLInputElement>('mo-chat').value = chat);

  const pick = el.closest<HTMLElement>('[data-select]')?.dataset.select;
  if (pick) {
    selected = pick;
    renderTargets();
    return loadDetail();
  }
  const range = el.closest<HTMLElement>('[data-hours]')?.dataset.hours;
  if (range) {
    hours = Number(range);
    return loadDetail();
  }

  const button = el.closest<HTMLElement>('button[data-act]');
  if (!button || !data) return;
  const channel = button.closest<HTMLElement>('[data-channel]')?.dataset.channel;
  const target = data.targets.find((t) => t.id === selected);
  switch (button.dataset.act) {
    case 'test-channel':
      return act(() => api('/api/monitor', { action: 'test-channel', id: channel }), 'Pesan tes terkirim');
    case 'delete-channel':
      if (await confirmAction({ title: 'Hapus channel ini?', message: 'Alert tidak lagi dikirim ke channel ini.', okText: 'Hapus' })) await act(() => api('/api/monitor', { action: 'delete-channel', id: channel }));
      return;
    case 'settings':
      return target && settingsDialog(target);
    case 'check':
      button.querySelector('svg')?.classList.add('animate-spin');
      return act(() => api('/api/monitor', { action: 'check', id: selected }));
    case 'toggle':
      return act(() => api('/api/monitor', { action: 'save-target', id: selected, enabled: !target?.enabled }));
    case 'dismiss':
      return act(() => api('/api/monitor', { action: 'dismiss', id: selected, rule: button.dataset.rule, subject: button.dataset.subject }));
    case 'remove':
      if (await confirmAction({ title: 'Berhenti memantau server ini?', message: 'Riwayat metrik dan insidennya ikut dihapus. Koneksi tersimpan tetap ada.', okText: 'Berhenti' })) await act(() => api('/api/monitor', { action: 'remove-target', id: selected }));
  }
});

root.addEventListener('change', (e) => {
  const el = e.target as HTMLInputElement;
  if (el.dataset.act === 'toggle-channel') void act(() => api('/api/monitor', { action: 'toggle-channel', id: el.closest<HTMLElement>('[data-channel]')!.dataset.channel, enabled: el.checked }));
});

$('mo-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!onSubmit) return;
  const ok = $<HTMLButtonElement>('mo-dialog-ok');
  ok.disabled = true;
  $('mo-dialog-error').classList.add('hidden');
  try {
    await onSubmit(new FormData($<HTMLFormElement>('mo-form')));
    closeDialog();
    await load();
  } catch (err: any) {
    dialogError(err.message);
  } finally {
    ok.disabled = false;
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('mo-dialog').classList.contains('flex')) closeDialog();
});

onView('monitor', load);
