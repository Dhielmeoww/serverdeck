/** Halaman Data Lakehouse: periksa server, pilih database sumber dan tabel, lalu pasang stack. */
import { api, confirmAction, currentHost, escapeHtml, formatBytes, ICON, onView, spinner, svg, toast } from './client';
import type { LakehouseConfig, SourceTable } from './lakehouse/templates';

interface Stack {
  installed: boolean;
  dir: string;
  services: { name: string; state: string; text: string; ok: boolean }[];
  bi: 'superset' | 'metabase' | 'none';
  exposed: boolean;
  ports: { airflow: number; bi: number; trino: number };
  compose: string;
}
interface Server {
  docker: string; compose: string; memAvailable: number; memTotal: number; cpus: number; arch: string; disk: number; ports: number[];
  requirements: Record<'small' | 'medium', { memory: number; disk: number; cpus: number }>;
}
interface Db { container: string; image: string; engine: 'postgres' | 'mysql'; host: string; port: number; network: string; user: string; database: string; hasPassword: boolean; problem?: string }
type Table = SourceTable & { rows: number; suggested?: string; problem?: string; selected?: boolean };

interface Jump { host: string; port: number; user: string; auth: 'password' | 'key'; hostKey: string; password?: string; key?: string }
/** Satu sumber di wizard. Password hanya ada di memori tab ini sampai dipasang. */
interface Source {
  name: string;
  /** Nama saat terakhir dipasang, supaya server menemukan password yang tersimpan. */
  savedAs?: string;
  engine: 'postgres' | 'mysql' | 'sample';
  host: string; port: number; database: string; schema: string; user: string; password?: string;
  network?: string; container?: string;
  jump?: Jump;
  tables: Table[];
}

const PROJECT = 'lakehouse';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const root = document.querySelector<HTMLElement>('[data-view-panel="lakehouse"]')!;
const form = $<HTMLFormElement>('lh-form');
const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
const show = (id: string, visible: boolean) => $(id).classList.toggle('hidden', !visible);

let loadedFor = '';
let server: Server | null = null;
let stack: Stack | null = null;
let databases: Db[] = [];
let sources: Source[] = [];
/** Sumber yang sedang diisi, dan posisinya di daftar (-1 = baru). */
let editing: { index: number; savedAs?: string } | null = null;
/** Indeks database terdeteksi, 'manual', atau 'sample'. */
let source = '';
let tables: Table[] = [];
/** Host key yang sudah disetujui, menurut "host:port". */
const approved = new Map<string, string>();
let timer: number | undefined;

const note = (tone: 'red' | 'amber', html: string) =>
  `<div class="mt-2 flex gap-2 rounded-lg border px-3 py-2 text-[12.5px] leading-relaxed ${tone === 'red' ? 'border-red-100 bg-red-50 text-red-800' : 'border-amber-100 bg-amber-50 text-amber-800'}">${svg(ICON.alert, 'mt-0.5 size-4 shrink-0')}<span>${html}</span></div>`;

// ---------- Kapasitas ----------

function renderServer() {
  if (!server) return;
  const need = server.requirements[field('size').value as 'small' | 'medium'];
  // Stack yang sudah berjalan memakai RAM-nya sendiri, jadi tidak dihitung kurang.
  const running = stack?.installed && stack.services.some((s) => s.state === 'running');
  const item = (label: string, value: string, target: string, ok: boolean) => `
    <div class="rounded-lg border border-slate-200 px-3 py-2.5">
      <p class="text-[12px] text-slate-500">${label}</p>
      <p class="mt-0.5 flex items-center gap-1.5 text-[14px] font-semibold ${ok ? 'text-slate-900' : 'text-red-700'}">${svg(ok ? ICON.check : ICON.alert, `size-4 ${ok ? 'text-emerald-600' : ''}`, 2.2)}${value}</p>
      <p class="text-[11.5px] text-slate-400">${target}</p>
    </div>`;
  const memOk = running || server.memAvailable >= need.memory;
  const diskOk = server.disk >= need.disk;
  const cpuOk = server.cpus >= need.cpus;
  const notes: string[] = [];
  if (!server.compose) notes.push(note('red', 'Plugin <code class="font-mono">docker compose</code> belum terpasang di server ini.'));
  if (!memOk) notes.push(note('red', 'RAM bebas kurang. Trino atau Airflow kemungkinan dihentikan paksa (OOM), dan container lain di server ini bisa ikut terganggu. Sebaiknya pakai server terpisah.'));
  if (!diskOk) notes.push(note('amber', 'Disk bebas kurang. Image saja membutuhkan sekitar 10 GB, belum termasuk data.'));
  $('lh-server').innerHTML = `<div class="grid grid-cols-2 gap-2 lg:grid-cols-4">
      ${item('RAM bebas', formatBytes(server.memAvailable), running ? 'stack ini sedang berjalan' : `butuh ± ${formatBytes(need.memory)} dari ${formatBytes(server.memTotal)}`, memOk)}
      ${item('Disk bebas', formatBytes(server.disk), `butuh ± ${formatBytes(need.disk)}`, diskOk)}
      ${item('CPU', `${server.cpus} core`, `disarankan ${need.cpus} core`, cpuOk)}
      ${item('Docker Compose', escapeHtml(server.compose || 'tidak ada'), `Docker ${escapeHtml(server.docker)}`, Boolean(server.compose))}
    </div>${notes.join('')}`;
  return memOk && diskOk;
}

// ---------- Daftar sumber ----------

const describe = (s: Source) => s.engine === 'sample' ? 'Database contoh' : `${s.engine === 'mysql' ? 'MySQL' : 'PostgreSQL'} · ${s.host}:${s.port}/${s.database}${s.engine === 'postgres' && s.schema !== 'public' ? `.${s.schema}` : ''}${s.jump ? ` · lewat ${s.jump.host}` : ''}`;

function renderSourceList() {
  $('lh-source-list').innerHTML = sources.map((s, i) => `
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-100 px-5 py-3 ${editing?.index === i ? 'bg-brand-50/60' : ''}">
      <div class="min-w-0 flex-1 basis-full sm:basis-0">
        <p class="text-[13px] font-semibold text-slate-900"><span class="font-mono">${escapeHtml(s.name)}</span> <span class="font-normal text-slate-400">· ${s.tables.length} tabel</span></p>
        <p class="truncate text-[12px] text-slate-500">${escapeHtml(describe(s))}</p>
      </div>
      <div class="flex gap-1">
        ${s.engine === 'sample' ? '' : `<button type="button" data-copy-source="${i}" class="btn-secondary h-8" title="Pakai koneksi yang sama untuk database lain">Database lain di server ini</button>`}
        <button type="button" data-edit-source="${i}" class="icon-btn" title="Ubah" aria-label="Ubah sumber ${escapeHtml(s.name)}">${svg(ICON.edit)}</button>
        <button type="button" data-remove-source="${i}" class="icon-btn hover:bg-red-50 hover:text-red-600" title="Hapus" aria-label="Hapus sumber ${escapeHtml(s.name)}">${svg(ICON.trash)}</button>
      </div>
    </div>`).join('');
  show('lh-add', !editing);
  show('lh-options-card', !editing && sources.length > 0);
}

// ---------- Editor sumber ----------

function openEditor(index: number, from?: Source) {
  editing = { index, savedAs: from?.savedAs };
  source = '';
  tables = [];
  $('lh-editor-title').textContent = index >= 0 ? `Ubah sumber ${sources[index].name}` : 'Sumber baru';
  show('lh-editor', true);
  show('lh-sources', !from);
  show('lh-source-form', false);
  $('lh-found').innerHTML = '';
  field('sourceName').value = '';
  if (from) {
    source = from.engine === 'sample' ? 'sample' : 'manual';
    fillForm(from);
    tables = from.tables.map((t) => ({ ...t, selected: true }));
    field('sourceName').value = index >= 0 ? from.name : '';
  }
  renderPicker();
  showTables();
  renderSourceList();
}

function closeEditor() {
  editing = null;
  for (const n of ['password', 'jumpPassword', 'jumpKey']) field(n).value = '';
  show('lh-editor', false);
  renderSourceList();
}

function renderPicker() {
  const card = (id: string, title: string, sub: string, disabled = false) => `
    <button type="button" data-source="${id}" aria-pressed="${source === id}" ${disabled ? 'disabled' : ''} class="rounded-lg border bg-white px-3 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${source === id ? 'border-brand-500 ring-2 ring-brand-100' : 'border-slate-200 hover:bg-slate-50'}">
      <span class="block truncate text-[13px] font-semibold text-slate-900">${title}</span>
      <span class="mt-0.5 block text-[12px] leading-snug text-slate-500">${sub}</span>
    </button>`;
  $('lh-sources').innerHTML =
    databases.map((d, i) => card(String(i), escapeHtml(d.container), escapeHtml(d.problem || `${d.image} · ${d.database || 'pilih database'}`), Boolean(d.problem))).join('') +
    card('manual', 'Database lain', 'Isi host, user, dan password. Bisa lewat jump server') +
    (sources.some((s, i) => s.engine === 'sample' && i !== editing?.index) ? '' : card('sample', 'Database contoh', 'Data penjualan buatan, untuk mencoba'));
}

function fillForm(s: Partial<Source>, hasPassword = false) {
  field('engine').value = s.engine === 'mysql' ? 'mysql' : 'postgres';
  field('host').value = s.host ?? '';
  field('port').value = String(s.port ?? 5432);
  field('user').value = s.user ?? '';
  field('password').value = s.password ?? '';
  (field('password') as HTMLInputElement).placeholder = hasPassword ? 'Kosongkan untuk memakai password milik container' : editing?.savedAs ? 'Kosongkan untuk memakai yang tersimpan' : '';
  field('database').value = s.database ?? '';
  field('schema').value = s.engine === 'mysql' ? 'public' : s.schema || 'public';
  (field('jump') as HTMLInputElement).checked = Boolean(s.jump);
  field('jumpHost').value = s.jump?.host ?? '';
  field('jumpPort').value = String(s.jump?.port ?? 22);
  field('jumpUser').value = s.jump?.user ?? '';
  field('jumpAuth').value = s.jump?.auth ?? 'key';
  field('jumpKey').value = s.jump?.key ?? '';
  field('jumpPassword').value = s.jump?.password ?? '';
  for (const n of ['jumpKey', 'jumpPassword']) if (editing?.savedAs) (field(n) as HTMLInputElement).placeholder = 'Kosongkan untuk memakai yang tersimpan';
  if (s.jump?.hostKey) approved.set(`${s.jump.host}:${s.jump.port}`, s.jump.hostKey);
  form.dataset.network = s.network ?? '';
  form.dataset.container = s.container ?? '';
  form.dataset.origin = s.network || s.container ? `${s.host}|${s.user}` : '';
  $('lh-source-note').textContent = s.network
    ? `Terhubung lewat jaringan Docker "${s.network}".`
    : 'localhost diarahkan ke host server ini. Database di host harus menerima koneksi dari jaringan Docker (listen_addresses / bind-address dan pg_hba.conf).';
  show('lh-source-form', s.engine !== 'sample');
  syncForm();
}

function pickSource(id: string) {
  source = id;
  tables = [];
  $('lh-found').innerHTML = '';
  renderPicker();
  showTables();
  if (id === 'sample') {
    show('lh-source-form', false);
    return void readTables();
  }
  const d = databases[Number(id)];
  fillForm(d ? { ...d, schema: 'public' } : {}, d?.hasPassword);
}

function syncForm() {
  const jump = (field('jump') as HTMLInputElement).checked;
  const key = field('jumpAuth').value === 'key';
  root.querySelector('[data-postgres]')!.classList.toggle('hidden', field('engine').value === 'mysql');
  root.querySelector('[data-jump-key]')!.classList.toggle('hidden', !key);
  root.querySelector('[data-jump-password]')!.classList.toggle('hidden', key);
  show('lh-jump', jump);
  show('lh-source-note', !jump);
}

/** Baca isian menjadi sumber. Host yang diganti berarti bukan container asalnya lagi. */
function draft(): Source {
  const get = (n: string) => field(n).value.trim();
  if (source === 'sample') return { name: get('sourceName'), engine: 'sample', host: '', port: 5432, database: '', schema: 'public', user: '', tables: [] };
  const [host, user] = (form.dataset.origin || '|').split('|');
  const jump = (field('jump') as HTMLInputElement).checked;
  const sameHost = !jump && Boolean(form.dataset.origin) && host === get('host');
  const jumpAt = `${get('jumpHost')}:${Number(get('jumpPort'))}`;
  return {
    name: get('sourceName'),
    savedAs: editing?.savedAs,
    engine: get('engine') as 'postgres' | 'mysql',
    host: get('host'), port: Number(get('port')), database: get('database'), schema: get('schema'), user: get('user'), password: field('password').value,
    ...(sameHost && form.dataset.network ? { network: form.dataset.network } : {}),
    ...(sameHost && user === get('user') && form.dataset.container ? { container: form.dataset.container } : {}),
    ...(jump ? { jump: {
      host: get('jumpHost'), port: Number(get('jumpPort')), user: get('jumpUser'), auth: get('jumpAuth') as Jump['auth'], hostKey: approved.get(jumpAt) ?? '',
      ...(get('jumpAuth') === 'key' ? { key: field('jumpKey').value } : { password: field('jumpPassword').value }),
    } } : {}),
    tables: [],
  };
}

/** Sidik jari jump server disetujui pengguna dulu, sebelum password atau key dikirim ke sana. */
async function approveJump(): Promise<boolean> {
  const { jump } = draft();
  if (!jump || jump.hostKey) return true;
  const { hostKey, fingerprint } = await api<{ hostKey: string; fingerprint: string }>('/api/lakehouse', { action: 'scan-jump', jump });
  const ok = await confirmAction({
    title: `Percaya jump server ${jump.host}?`,
    message: `Sidik jari ${hostKey.split(' ')[0]}: ${fingerprint}. Cocokkan dengan milik server itu sebelum melanjutkan.`,
    okText: 'Percaya', danger: false,
  });
  if (ok) approved.set(`${jump.host}:${jump.port}`, hostKey);
  return ok;
}

/** Jalankan aksi dengan tombol yang menunjukkan prosesnya, lalu tampilkan kesalahannya. */
async function busy(id: string, label: string, run: () => Promise<void>) {
  const btn = $<HTMLButtonElement>(id);
  if (btn.disabled) return;
  const html = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `${spinner('size-4')}${label}`;
  try {
    await run();
  } catch (err: any) {
    toast(err.message, 'error', 9000);
  } finally {
    btn.disabled = false;
    btn.innerHTML = html;
  }
}

const browse = () => busy('lh-browse', 'Menghubungkan…', async () => {
  if (!(await approveJump())) return;
  const current = editing;
  const res = await api<{ databases: string[]; schemas: string[] }>('/api/lakehouse', { action: 'browse', project: PROJECT, source: draft() });
  if (editing !== current) return;
  const chips = (label: string, kind: string, names: string[], active: string) => names.length
    ? `<div class="mt-2 flex flex-wrap items-center gap-1.5"><span class="mr-1 text-[12px] text-slate-500">${label}</span>${names.map((n) => `<button type="button" data-pick="${kind}" data-value="${escapeHtml(n)}" aria-pressed="${n === active}" class="rounded-md border px-2 py-1 font-mono text-[12px] ${n === active ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}">${escapeHtml(n)}</button>`).join('')}</div>`
    : '';
  $('lh-found').innerHTML = chips('Database:', 'database', res.databases, field('database').value) + chips('Skema:', 'schema', res.schemas, field('schema').value)
    || '<p class="text-[12px] text-slate-500">Terhubung, tetapi tidak ada database yang boleh dibaca user ini.</p>';
});

const readTables = () => busy(source === 'sample' ? 'lh-save-source' : 'lh-read', 'Membaca skema…', async () => {
  if (!(await approveJump())) return;
  const current = editing;
  const picked = source;
  const res = await api<{ tables: Table[] }>('/api/lakehouse', { action: 'tables', project: PROJECT, source: draft() });
  if (editing !== current || source !== picked) return;
  if (!res.tables.length) return void toast('Tidak ada tabel yang bisa dibaca di skema ini.', 'error', 6000);
  // Membaca ulang tidak menghilangkan pilihan yang sudah dibuat.
  const before = new Map(tables.map((t) => [t.name, t]));
  tables = res.tables.map((t) => {
    const old = before.get(t.name);
    return before.size
      ? { ...t, selected: Boolean(old?.selected) && !t.problem, cursor: old ? t.columns.some((c) => c.name === old.cursor) ? old.cursor : undefined : t.suggested }
      : { ...t, cursor: t.suggested, selected: res.tables.length <= 30 && !t.problem };
  });
  $<HTMLInputElement>('lh-filter').value = '';
  if (!field('sourceName').value) field('sourceName').value = suggestName();
  showTables();
});

function suggestName(): string {
  const base = (source === 'sample' ? 'sample' : field('database').value || 'db').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 20).replace(/_+$/, '') || 'db';
  const used = new Set(['lakehouse', 'system', 'jmx', ...sources.filter((_, i) => i !== editing?.index).map((s) => s.name)]);
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
  return name;
}

function showTables() {
  const any = tables.length > 0;
  for (const id of ['lh-tables-card', 'lh-name-field', 'lh-save-source', 'lh-name-hint']) show(id, any);
  if (any) renderTables();
}

function saveSource() {
  const s = draft();
  const others = sources.filter((_, i) => i !== editing?.index);
  if (!/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(s.name)) return toast('Nama sumber: huruf kecil, angka, dan garis bawah, diawali huruf.', 'error');
  if (['lakehouse', 'system', 'jmx'].includes(s.name)) return toast(`Nama "${s.name}" sudah dipakai sistem.`, 'error');
  if (others.some((o) => o.name === s.name)) return toast(`Nama "${s.name}" sudah dipakai sumber lain.`, 'error');
  s.tables = tables.filter((t) => t.selected).map(({ name, columns, cursor }) => ({ name, columns, cursor }) as Table);
  if (!s.tables.length) return toast('Pilih minimal satu tabel.', 'error');
  if (editing!.index >= 0) sources[editing!.index] = s;
  else sources.push(s);
  $('lh-files').innerHTML = '';
  closeEditor();
}

function visibleTables() {
  const q = $<HTMLInputElement>('lh-filter').value.trim().toLowerCase();
  return tables.map((t, i) => ({ t, i })).filter(({ t }) => t.name.toLowerCase().includes(q));
}

function renderTables() {
  const timeColumns = (t: Table) => t.columns.filter((c) => /^(timestamp|datetime)/.test(c.type));
  $('lh-tables').innerHTML = `<table class="w-full text-left text-[13px]"><tbody>${visibleTables().map(({ t, i }) => {
    const options = t.columns.some((c) => c.pk) ? timeColumns(t) : [];
    return `
      <tr class="border-b border-slate-50 last:border-0">
        <td class="min-w-[120px] py-2 pl-4"><label class="flex items-center gap-2.5"><input type="checkbox" data-table="${i}" class="size-4 accent-brand-600" ${t.selected ? 'checked' : ''} ${t.problem ? 'disabled' : ''} /><span class="break-all font-mono text-[12.5px] ${t.problem ? 'text-slate-400' : 'text-slate-900'}">${escapeHtml(t.name)}</span></label>${t.problem ? `<p class="pl-6 text-[12px] text-amber-700">${escapeHtml(t.problem)}</p>` : ''}</td>
        <td class="hidden px-3 py-2 text-[12px] tabular-nums text-slate-400 sm:table-cell">${t.columns.length} kolom${t.rows ? ` · ± ${t.rows.toLocaleString('id-ID')} baris` : ''}</td>
        <td class="py-1.5 pl-3 pr-5 text-right"><select data-cursor="${i}" class="field-input inline-block h-8 w-auto max-w-[130px] py-0 sm:max-w-[220px] text-[12.5px]" aria-label="Cara menyalin ${escapeHtml(t.name)}">
          <option value="">Salin penuh</option>${options.map((c) => `<option value="${escapeHtml(c.name)}" ${t.cursor === c.name ? 'selected' : ''}>Inkremental: ${escapeHtml(c.name)}</option>`).join('')}</select></td>
      </tr>`;
  }).join('')}</tbody></table>`;
  countTables();
  showExample();
}

function showExample() {
  $('lh-name-example').textContent = `${field('sourceName').value || 'hr'}_${tables[0]?.name.toLowerCase() ?? 'tabel'}`;
}

function countTables() {
  const n = tables.filter((t) => t.selected).length;
  $('lh-tables-count').textContent = `${n} dari ${tables.length} dipilih. Inkremental hanya mengambil baris yang berubah; baris yang dihapus di sumber tidak ikut terhapus.`;
}

// ---------- Konfigurasi ----------

function config() {
  const get = (n: string) => field(n).value;
  return {
    project: PROJECT,
    sources,
    bi: get('bi'), size: get('size'), bind: get('bind'), schedule: get('schedule'), timezone: get('timezone'),
    ports: { airflow: Number(get('portAirflow')), bi: Number(get('portBi')), trino: Number(get('portTrino')) },
  };
}

/** Port yang dipakai proses lain. Port milik stack ini sendiri tidak dihitung. */
function busyPorts(): number[] {
  const own = stack?.installed && stack.services.some((s) => s.state === 'running') ? Object.values(stack.ports) : [];
  return (server?.ports ?? []).filter((p) => !own.includes(p));
}

function defaultPorts() {
  const busy = new Set(busyPorts());
  const free = (start: number) => {
    let p = start;
    while (busy.has(p)) p++;
    busy.add(p);
    return String(p);
  };
  const own = stack?.installed ? stack.ports : null;
  field('portAirflow').value = own?.airflow ? String(own.airflow) : free(8085);
  field('portBi').value = own?.bi ? String(own.bi) : free(8088);
  field('portTrino').value = own?.trino ? String(own.trino) : free(8090);
}

function showError(message: string) {
  $('lh-error').textContent = message;
  show('lh-error', Boolean(message));
}

async function preview() {
  showError('');
  try {
    const { files } = await api<{ files: Record<string, string> }>('/api/lakehouse', { action: 'preview', config: config() });
    $('lh-files').innerHTML = `<div class="card overflow-hidden"><p class="border-b border-slate-100 px-4 py-3 text-[12.5px] text-slate-500">${Object.keys(files).length} file, ditambah <code class="font-mono">.env</code> berisi password yang dibuat otomatis.</p>${Object.entries(files).map(([name, text]) => `
      <details class="border-b border-slate-100 last:border-0"><summary class="cursor-pointer px-4 py-2 font-mono text-[12.5px] text-slate-700 hover:bg-slate-50">${escapeHtml(name)}</summary><pre class="max-h-96 overflow-auto bg-slate-950 p-4 font-mono text-[11.5px] leading-relaxed text-slate-200">${escapeHtml(text)}</pre></details>`).join('')}</div>`;
  } catch (err: any) {
    showError(err.message);
  }
}

async function deploy() {
  showError('');
  const c = config();
  const clash = busyPorts().filter((p) => [c.ports.airflow, c.ports.trino, ...(c.bi === 'none' ? [] : [c.ports.bi])].includes(p));
  if (clash.length) return showError(`Port ${clash.join(', ')} sudah dipakai di server ini. Pilih port lain.`);
  if (!renderServer()) {
    const ok = await confirmAction({ title: 'Kapasitas server kurang', message: 'RAM atau disk bebas di bawah kebutuhan. Container lain di server ini bisa ikut mati bila memori habis. Tetap pasang?', okText: 'Tetap pasang' });
    if (!ok) return;
  } else {
    const ok = await confirmAction({
      title: stack?.installed ? 'Perbarui stack lakehouse?' : 'Pasang stack lakehouse?',
      message: `File ditulis ke ${stack?.dir}${stack?.installed ? ' (versi lama dicadangkan)' : ''}, lalu docker compose dijalankan di terminal. Unduhan pertama beberapa GB.`,
      okText: 'Lanjutkan', danger: false,
    });
    if (!ok) return;
  }
  const btn = $<HTMLButtonElement>('lh-deploy');
  btn.disabled = true;
  try {
    const { result } = await api<{ result: { dir: string; command: string; backup: string } }>('/api/lakehouse', { action: 'deploy', config: c });
    window.runInTerminal?.(result.command);
    toast(`${result.backup ? `Versi lama dicadangkan di ${result.backup}. ` : ''}File ditulis ke ${result.dir}. Pemasangan berjalan di terminal.`, 'success', 7000);
    show('lh-form', false);
    // Password yang diketik sudah tersimpan di server: buang dari memori tab.
    sources = sources.map((s) => ({ ...s, savedAs: s.name, password: '', ...(s.jump ? { jump: { ...s.jump, password: '', key: '' } } : {}) }));
    installed = sources;
    stack = null;
    await refreshStack();
  } catch (err: any) {
    showError(err.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Stack terpasang ----------

/** Sumber yang benar-benar terpasang, terpisah dari yang sedang disunting di wizard. */
let installed: Source[] = [];

function exampleQuery(): string {
  const at = (s: Source) => `${s.name}.${s.engine === 'sample' ? 'public' : s.schema}.${s.tables[0].name}`;
  const [a, b] = installed;
  return b ? `SELECT … FROM ${at(a)} a JOIN ${at(b)} b ON a.… = b.…` : `SELECT * FROM ${at(a)} LIMIT 10`;
}

function renderStack() {
  const box = $('lh-stack');
  if (!stack?.installed) {
    box.innerHTML = '';
    return;
  }
  const host = currentHost().split('@').pop() || 'server';
  const bi = stack.bi === 'superset' ? 'Superset' : 'Metabase';
  const links = [{ label: 'Airflow', port: stack.ports.airflow }, ...(stack.bi === 'none' ? [] : [{ label: bi, port: stack.ports.bi }])];
  const good = stack.services.filter((s) => s.ok).length;
  const tunnel = `ssh ${[...links.map((l) => l.port), stack.ports.trino].map((p) => `-L ${p}:localhost:${p}`).join(' ')} ${currentHost()}`;
  box.innerHTML = `
    <div class="card overflow-hidden">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
        <div class="min-w-0">
          <p class="flex items-center gap-2 text-[14px] font-semibold text-slate-900">Stack lakehouse <span class="badge ${good === stack.services.length && good ? 'badge-green' : 'badge-amber'}">${good}/${stack.services.length} siap</span></p>
          <p class="mt-0.5 truncate font-mono text-[12px] text-slate-400">${escapeHtml(stack.dir)}</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" data-act="run" class="btn-primary">${svg(ICON.play)}Jalankan pipeline</button>
          <button type="button" data-act="up" class="btn-secondary">${svg(ICON.refresh)}Nyalakan / perbarui</button>
          <button type="button" data-act="logs" class="btn-secondary">${svg(ICON.output)}Log</button>
          <button type="button" data-act="folder" class="btn-secondary">${svg(ICON.folder)}File</button>
          <button type="button" data-act="edit" class="btn-secondary">${svg(ICON.edit)}Ubah</button>
          <button type="button" data-act="down" class="btn-secondary">${svg(ICON.stop)}Hentikan</button>
        </div>
      </div>
      ${installed.length ? `<div class="border-b border-slate-100 px-5 py-4">
        <p class="mb-2 text-[12px] font-semibold uppercase tracking-wide text-slate-500">Sumber</p>
        <div class="flex flex-wrap items-center gap-2">${installed.map((s) => `<span class="badge badge-slate" title="${escapeHtml(describe(s))}"><span class="font-mono">${escapeHtml(s.name)}</span> · ${s.tables.length} tabel</span>`).join('')}
          <button type="button" data-act="sql" class="btn-secondary h-8">${svg(ICON.terminal)}Buka SQL</button></div>
        <p class="mt-2 break-words text-[12px] leading-relaxed text-slate-500">Query lintas database: <code class="break-all font-mono text-slate-700">${escapeHtml(exampleQuery())}</code></p>
      </div>` : ''}
      <div class="grid gap-6 p-5 lg:grid-cols-2">
        <div class="min-w-0">
          <p class="mb-2 text-[12px] font-semibold uppercase tracking-wide text-slate-500">Layanan</p>
          <ul class="space-y-1.5">${stack.services.map((s) => `<li class="flex items-center justify-between gap-3 text-[13px]"><span class="flex min-w-0 items-center gap-2"><span class="size-2 shrink-0 rounded-full ${s.ok ? 'bg-emerald-500' : s.state === 'running' || s.state === 'created' ? 'bg-amber-400' : 'bg-red-500'}"></span><span class="truncate font-mono text-[12.5px] text-slate-800">${escapeHtml(s.name)}</span></span><span class="truncate text-[12px] text-slate-400">${escapeHtml(s.text)}</span></li>`).join('') || '<li class="text-[13px] text-slate-400">Belum ada container. Lihat terminal, image mungkin masih diunduh.</li>'}</ul>
        </div>
        <div class="min-w-0">
          <p class="mb-2 text-[12px] font-semibold uppercase tracking-wide text-slate-500">Membuka UI</p>
          ${stack.exposed ? '' : `<p class="text-[13px] leading-relaxed text-slate-600">Port hanya terbuka di localhost server. Jalankan ini di komputermu, lalu buka tautan di bawah:</p>
            <pre class="mt-2 overflow-x-auto rounded-lg bg-slate-950 p-3 font-mono text-[12px] text-slate-200">${escapeHtml(tunnel)}</pre>`}
          <div class="mt-3 flex flex-wrap gap-2">${links.map((l) => `<a href="http://${stack!.exposed ? escapeHtml(host) : 'localhost'}:${l.port}" target="_blank" rel="noopener" class="btn-secondary">${svg(ICON.external)}${l.label}</a>`).join('')}
            <button type="button" data-act="credentials" class="btn-secondary">${svg(ICON.key)}Tampilkan login</button></div>
          <div id="lh-login" class="mt-3"></div>
        </div>
      </div>
    </div>`;
}

async function refreshStack() {
  window.clearTimeout(timer);
  if (root.classList.contains('hidden')) return;
  try {
    const next = (await api<{ stack: Stack }>(`/api/lakehouse?project=${PROJECT}&view=status`)).stack;
    // Render ulang hanya bila berubah, supaya login yang sedang ditampilkan tidak hilang.
    if (JSON.stringify(next) !== JSON.stringify(stack)) {
      stack = next;
      renderStack();
    }
  } catch {
    // Koneksi terputus sesaat: coba lagi pada putaran berikutnya.
  }
  if (stack?.installed) timer = window.setTimeout(refreshStack, 8000);
}

async function stackAction(name: string) {
  const s = stack!;
  const run = (args: string) => window.runInTerminal?.(`${s.compose} ${args}`);
  if (name === 'run') return run('exec airflow-scheduler airflow dags trigger lakehouse');
  if (name === 'sql') return run('exec trino trino');
  if (name === 'up') return run('up -d --build --remove-orphans');
  if (name === 'logs') return run('logs --tail 100 -f');
  if (name === 'folder') return window.openInFiles?.(s.dir);
  if (name === 'edit') return show('lh-form', $('lh-form').classList.contains('hidden'));
  if (name === 'down') {
    const ok = await confirmAction({ title: 'Hentikan stack lakehouse?', message: 'Semua container stack ini dihapus. Data di volume tetap tersimpan dan dipakai lagi saat dinyalakan.', okText: 'Hentikan' });
    return ok ? run('down') : undefined;
  }
  if (name === 'credentials') {
    try {
      const { login } = await api<{ login: { user: string; email: string; password: string } }>('/api/lakehouse', { action: 'credentials', project: PROJECT });
      $('lh-login').innerHTML = `<dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-lg border border-slate-200 p-3 text-[12.5px]">
        <dt class="text-slate-500">${s.bi === 'metabase' ? 'User Airflow' : 'User'}</dt><dd class="font-mono text-slate-900">${escapeHtml(login.user)}</dd>
        ${s.bi === 'metabase' ? `<dt class="text-slate-500">Email Metabase</dt><dd class="font-mono text-slate-900">${escapeHtml(login.email)}</dd>` : ''}
        <dt class="text-slate-500">Password</dt><dd class="break-all font-mono text-slate-900">${escapeHtml(login.password)}</dd></dl>`;
    } catch (err: any) {
      toast(err.message, 'error');
    }
  }
}

// ---------- Muat & event ----------

async function load() {
  window.clearTimeout(timer);
  $('lh-state').innerHTML = `<div class="card flex items-center justify-center gap-2 py-16 text-[13px] text-slate-500">${spinner('size-4 text-brand-600')}Memeriksa server…</div>`;
  $('lh-stack').innerHTML = '';
  show('lh-form', false);
  let saved: LakehouseConfig | null;
  try {
    ({ stack, server, databases, config: saved } = await api<{ stack: Stack; server: Server; databases: Db[]; config: LakehouseConfig | null }>(`/api/lakehouse?project=${PROJECT}`));
  } catch (err: any) {
    loadedFor = '';
    $('lh-state').innerHTML = `<div class="card px-6 py-14 text-center"><p class="text-[15px] font-semibold text-slate-900">Server tidak bisa disiapkan</p><p class="mt-1 text-[13px] text-slate-500">${escapeHtml(err.message)}</p></div>`;
    return;
  }
  $('lh-state').innerHTML = '';
  $('lh-files').innerHTML = '';
  showError('');
  installed = saved && stack.installed ? saved.sources.map((x) => ({ ...x, tables: x.tables.map((t) => ({ ...t, rows: 0 })) })) : [];
  sources = installed.map((s) => ({ ...s, savedAs: s.name }));
  if (saved && stack.installed) {
    for (const n of ['bi', 'size', 'bind', 'schedule', 'timezone'] as const) field(n).value = saved[n];
    show('lh-bind-note', saved.bind === '0.0.0.0');
  }
  closeEditor();
  if (!sources.length) openEditor(-1);
  defaultPorts();
  renderServer();
  renderStack();
  show('lh-form', !stack.installed);
  if (stack.installed) timer = window.setTimeout(refreshStack, 8000);
}

root.addEventListener('click', (e) => {
  const el = e.target as HTMLElement;
  if (el.closest('#lh-refresh')) return void load();
  const src = el.closest<HTMLElement>('[data-source]')?.dataset.source;
  if (src) return pickSource(src);
  if (el.closest('#lh-add')) return openEditor(-1);
  if (el.closest('#lh-browse')) return void browse();
  if (el.closest('#lh-save-source')) return void saveSource();
  if (el.closest('#lh-cancel-source')) return closeEditor();
  const row = el.closest<HTMLElement>('[data-edit-source],[data-copy-source],[data-remove-source]')?.dataset;
  if (row?.editSource) return openEditor(Number(row.editSource), sources[Number(row.editSource)]);
  if (row?.copySource) return openEditor(-1, { ...sources[Number(row.copySource)], name: '', database: '', tables: [] });
  if (row?.removeSource) {
    sources.splice(Number(row.removeSource), 1);
    return closeEditor();
  }
  const pick = el.closest<HTMLElement>('[data-pick]');
  if (pick) {
    const { pick: kind, value } = pick.dataset;
    if (field(kind!).value !== value) forgetTables();
    field(kind!).value = value!;
    // Skema berbeda di tiap database Postgres: cari lagi setelah database dipilih.
    if (kind === 'database' && field('engine').value === 'postgres') return void browse();
    pick.parentElement!.querySelectorAll('[data-pick]').forEach((p) => {
      p.setAttribute('aria-pressed', String(p === pick));
      for (const c of ['border-brand-500', 'bg-brand-50', 'text-brand-700']) p.classList.toggle(c, p === pick);
    });
    return;
  }
  if (el.closest('#lh-read')) return void readTables();
  if (el.closest('#lh-preview')) return void preview();
  if (el.closest('#lh-all')) {
    const list = visibleTables().filter(({ t }) => !t.problem);
    const on = !list.every(({ t }) => t.selected);
    list.forEach(({ t }) => (t.selected = on));
    return renderTables();
  }
  const action = el.closest<HTMLElement>('[data-act]')?.dataset.act;
  if (action && stack?.installed) void stackAction(action);
});

/** Alamat berganti: daftar tabel yang sudah dibaca tidak berlaku lagi. */
function forgetTables() {
  tables = [];
  showTables();
}

form.addEventListener('change', (e) => {
  const el = e.target as HTMLInputElement;
  if (el.dataset.table) {
    tables[Number(el.dataset.table)].selected = el.checked;
    countTables();
  }
  if (el.dataset.cursor) tables[Number(el.dataset.cursor)].cursor = el.value || undefined;
  if (el.name === 'size') renderServer();
  if (el.name === 'bind') show('lh-bind-note', el.value === '0.0.0.0');
  if (['engine', 'jump', 'jumpAuth'].includes(el.name)) syncForm();
  if (el.name === 'engine') {
    if (['5432', '3306'].includes(field('port').value)) field('port').value = el.value === 'mysql' ? '3306' : '5432';
  }
  if (['engine', 'host', 'port', 'database', 'schema', 'user', 'jump', 'jumpHost', 'jumpPort'].includes(el.name) && tables.length) forgetTables();
});

$('lh-filter').addEventListener('input', renderTables);
field('sourceName').addEventListener('input', showExample);

form.addEventListener('submit', (e) => {
  e.preventDefault();
  // Enter di kolom sumber berarti "baca tabel", bukan langsung memasang.
  if (!editing) void deploy();
  else if (tables.length) saveSource();
  else if (source) void readTables();
});

onView('lakehouse', () => {
  const host = currentHost();
  if (loadedFor === host) return void refreshStack();
  loadedFor = host;
  void load();
});
