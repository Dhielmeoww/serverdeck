/**
 * Sisi server untuk stack data lakehouse: periksa kapasitas, temukan database
 * yang sudah ada, baca skemanya, tulis file stack, dan pantau containernya.
 *
 * Perintah berat (`docker compose up --build`) sengaja tidak dijalankan di sini,
 * melainkan diketik ke terminal pengguna supaya prosesnya terlihat.
 */
import { createHash, randomBytes } from 'node:crypto';
import { docker, dockerAccess, DockerError, dockerOk } from '../docker';
import { SSHManager, shellQuote } from '../ssh-session';
import {
  envFile, generateFiles, MARKER, REQUIREMENTS, SAMPLE_TABLES, SECRET_KEYS, sourceEnv, sourceErrors, suggestCursor, tableProblem,
  TUNNEL_DOCKERFILE, TUNNEL_PORT, TUNNEL_SCRIPT, validateConfig, VERSIONS, WIZARD_FILE,
  type JumpServer, type LakehouseConfig, type Secrets, type SourceConfig, type SourceSecrets, type SourceTable,
} from './templates';

const fail = (message: string, status = 400) => new DockerError(message, status);

async function sh(sessionId: string, script: string, timeoutMs = 60_000, stdin?: string) {
  const session = SSHManager.getSession(sessionId);
  if (!session) throw fail('Tidak ada sesi SSH aktif', 401);
  return SSHManager.execCommand(sessionId, SSHManager.buildCommand(session, script), timeoutMs, stdin);
}

function stackDir(sessionId: string, project: string): string {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(project)) throw fail('Nama stack tidak valid.');
  const home = SSHManager.getSession(sessionId)?.homeDir || '';
  if (!home.startsWith('/')) throw fail('Folder home server tidak diketahui.');
  return `${home === '/' ? '' : home}/${project}`;
}

// ---------- Pemeriksaan server ----------

export async function preflight(sessionId: string) {
  const { version } = await dockerAccess(sessionId, true);
  const compose = await docker(sessionId, ['compose', 'version', '--short'], 20_000);
  const root = (await dockerOk(sessionId, ['info', '--format', '{{.DockerRootDir}}'])).trim();
  const res = await sh(sessionId, `export LC_ALL=C
echo "mem $(awk '/^MemAvailable/{print $2}' /proc/meminfo) $(awk '/^MemTotal/{print $2}' /proc/meminfo)"
echo "cpu $(grep -c '^processor' /proc/cpuinfo)"
echo "arch $(uname -m)"
D=${shellQuote(root)}; [ -d "$D" ] || D=/
echo "disk $(df -Pk "$D" | awk 'NR==2{print $4}')"
{ ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null; } | awk '{for(i=1;i<=NF;i++) if($i ~ /:[0-9]+$/){n=split($i,a,":"); print "port " a[n]; break}}' | sort -u`);
  const lines = res.stdout.split('\n').map((l) => l.trim().split(' '));
  const get = (k: string) => lines.find((l) => l[0] === k) ?? [];
  return {
    docker: version,
    compose: compose.exitCode === 0 ? compose.stdout.trim() : '',
    memAvailable: Number(get('mem')[1] || 0) * 1024,
    memTotal: Number(get('mem')[2] || 0) * 1024,
    cpus: Number(get('cpu')[1] || 0),
    arch: get('arch')[1] || '',
    disk: Number(get('disk')[1] || 0) * 1024,
    ports: lines.filter((l) => l[0] === 'port').map((l) => Number(l[1])),
    requirements: REQUIREMENTS,
  };
}

// ---------- Database yang sudah ada ----------

export interface DetectedDb {
  container: string;
  image: string;
  engine: 'postgres' | 'mysql';
  host: string;
  port: number;
  network: string;
  user: string;
  database: string;
  hasPassword: boolean;
  /** Terisi bila container ini tidak bisa dijangkau stack. */
  problem?: string;
}

const HOST_GATEWAY = 'host.docker.internal';

async function inspectDb(sessionId: string, ids: string[]) {
  const list = JSON.parse(await dockerOk(sessionId, ['inspect', '--type', 'container', ...ids])) as any[];
  return list.map((c) => ({
    raw: c,
    name: String(c.Name).replace(/^\//, ''),
    env: Object.fromEntries((c.Config?.Env ?? []).map((e: string) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])) as Record<string, string>,
  }));
}

const DB_IMAGE = /(^|\/)(postgres|postgis|timescaledb|timescaledb-ha|pgvector|supabase-postgres|postgresql|mysql|mysql-server|mariadb|percona|percona-server)(:|@|$)/i;

export async function detectDatabases(sessionId: string, project: string): Promise<DetectedDb[]> {
  const out = await dockerOk(sessionId, ['ps', '--format', '{{.ID}}|{{.Image}}|{{.Label "com.docker.compose.project"}}']);
  const ids = out.split('\n').map((l) => l.split('|')).filter(([id, image, stack]) => id && DB_IMAGE.test(image) && stack !== project).map(([id]) => id);
  if (!ids.length) return [];

  return (await inspectDb(sessionId, ids)).map(({ raw, name, env }) => {
    const image: string = raw.Config.Image;
    const engine = /mysql|mariadb|percona/i.test(image) ? 'mysql' : 'postgres';
    const inner = engine === 'mysql' ? 3306 : 5432;
    const networks = Object.keys(raw.NetworkSettings?.Networks ?? {});
    // Jaringan "bridge" bawaan tidak punya DNS nama container dan tidak bisa dipakai Compose.
    const network = networks.find((n) => !['bridge', 'host', 'none'].includes(n)) ?? '';
    const published = (raw.NetworkSettings?.Ports?.[`${inner}/tcp`] ?? []) as { HostIp: string; HostPort: string }[];
    const open = published.find((p) => !/^(127\.|::1$)/.test(p.HostIp));
    const onHost = networks.includes('host');
    return {
      container: name,
      image,
      engine,
      host: network ? name : HOST_GATEWAY,
      port: network || onHost ? inner : Number(open?.HostPort || inner),
      network,
      user: engine === 'mysql' ? env.MYSQL_USER || env.MARIADB_USER || 'root' : env.POSTGRES_USER || 'postgres',
      database: engine === 'mysql' ? env.MYSQL_DATABASE || env.MARIADB_DATABASE || '' : env.POSTGRES_DB || env.POSTGRES_USER || 'postgres',
      hasPassword: Boolean(containerPassword(engine, env)),
      problem: network || onHost || open ? undefined : 'Hanya ada di jaringan bridge bawaan dan portnya tidak dipublikasikan ke jaringan Docker.',
    };
  });
}

function containerPassword(engine: string, env: Record<string, string>): string {
  if (engine !== 'mysql') return env.POSTGRES_PASSWORD || '';
  return env.MYSQL_USER || env.MARIADB_USER
    ? env.MYSQL_PASSWORD || env.MARIADB_PASSWORD || ''
    : env.MYSQL_ROOT_PASSWORD || env.MARIADB_ROOT_PASSWORD || '';
}

/** localhost dari dalam container berarti container itu sendiri: arahkan ke host. */
const reachableHost = (host: string) => (/^(localhost|127(\.\d+){3}|::1)$/i.test(host.trim()) ? HOST_GATEWAY : host.trim());

const oneLine = (value: string, label: string) => {
  if (/[\r\n]/.test(value)) throw fail(`${label} tidak boleh berisi baris baru.`);
  return value;
};

function readKey(input: any): string {
  const key = String(input ?? '').replace(/\r\n/g, '\n').trim();
  if (!key) return '';
  if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]+\n-----END [A-Z ]*PRIVATE KEY-----$/.test(key)) throw fail('Private key jump server harus berformat OpenSSH atau PEM.');
  return Buffer.from(`${key}\n`).toString('base64');
}

/**
 * Rahasia satu sumber, menurut urutan: yang baru diketik, milik container DB,
 * lalu yang tersimpan di .env stack. Tidak pernah dikirim ke browser.
 *
 * Yang tersimpan hanya dipakai bila alamat dan usernya sama, supaya password
 * tidak terkirim ke server lain setelah alamatnya diganti.
 */
async function sourceSecrets(sessionId: string, input: any, src: SourceConfig, saved: SavedStack | null): Promise<SourceSecrets> {
  const old = saved?.config?.sources.find((s) => s.name === String(input?.savedAs || src.name));
  const same = (a?: { host: string; port: number; user: string }, b?: { host: string; port: number; user: string }) =>
    Boolean(a && b && a.host === b.host && a.port === b.port && a.user === b.user);
  const stored = (key: 'PASSWORD' | 'JUMP_PASSWORD' | 'JUMP_KEY') => (old ? saved?.env[sourceEnv(old.name, key)] ?? '' : '');

  let password = oneLine(String(input?.password ?? ''), 'Password');
  if (!password && src.container && !src.jump) {
    const [{ env }] = await inspectDb(sessionId, [src.container]);
    password = containerPassword(src.engine, env);
  }
  const jumpSame = same(old?.jump, src.jump);
  if (!password && same(old, src) && (jumpSame || (!old?.jump && !src.jump))) password = stored('PASSWORD');

  return {
    password,
    jumpPassword: oneLine(String(input?.jump?.password ?? ''), 'Password jump server') || (jumpSame ? stored('JUMP_PASSWORD') : ''),
    jumpKey: readKey(input?.jump?.key) || (jumpSame ? stored('JUMP_KEY') : ''),
  };
}

const b64 = (text: string) => Buffer.from(text).toString('base64');
const TUNNEL_IMAGE = 'serverdeck-tunnel:1';

/** Buang progres unduhan image, sisakan pesan dari programnya. */
const lastWords = (text: string) => text.split('\n')
  .filter((l) => l.trim() && !/^(Unable to find image|[\w./:-]+: Pulling|[0-9a-f]{12}: |Digest:|Status:|mysql: \[Warning\]|Warning: Permanently|\[INFO)/.test(l)).slice(-4).join(' ').trim();

/** Image klien SSH kecil, dibuat sekali di server tujuan. */
async function ensureTunnelImage(sessionId: string, prefix: string) {
  const res = await sh(sessionId, `${prefix} image inspect ${TUNNEL_IMAGE} >/dev/null 2>&1 || ${prefix} build -q -t ${TUNNEL_IMAGE} - >/dev/null`, 5 * 60_000, TUNNEL_DOCKERFILE);
  if (res.exitCode !== 0) throw fail(`Image tunnel gagal dibuat: ${lastWords(res.stderr)}`, 500);
}

/** Host key jump server beserta sidik jarinya, untuk disetujui pengguna sebelum password dikirim. */
export async function scanJump(sessionId: string, input: any): Promise<{ hostKey: string; fingerprint: string }> {
  const jump = readJump({ ...input, hostKey: 'x x' })!;
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,252}$/.test(jump.host)) throw fail('Host jump server tidak valid.');
  if (!Number.isInteger(jump.port) || jump.port < 1 || jump.port > 65535) throw fail('Port jump server tidak valid.');
  const { prefix } = await dockerAccess(sessionId);
  await ensureTunnelImage(sessionId, prefix);
  const res = await sh(sessionId, `${prefix} run --rm --add-host ${HOST_GATEWAY}:host-gateway ${TUNNEL_IMAGE} ssh-keyscan -T 10 -p ${jump.port} ${shellQuote(jump.host)} 2>/dev/null`);
  const keys = res.stdout.split('\n').map((l) => l.trim().split(' ')).filter((p) => p.length === 3 && !p[0].startsWith('#'));
  const key = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa'].map((type) => keys.find((k) => k[1] === type)).find(Boolean);
  if (!key) throw fail(`Jump server ${jump.host}:${jump.port} tidak menjawab dari server ini.`);
  return {
    hostKey: `${key[1]} ${key[2]}`,
    fingerprint: `SHA256:${createHash('sha256').update(Buffer.from(key[2], 'base64')).digest('base64').replace(/=+$/, '')}`,
  };
}

/**
 * Kueri lewat container klien sekali pakai, dari jaringan yang sama dengan yang
 * nanti dipakai Trino. Rahasia dikirim lewat stdin → env-file, sehingga tidak
 * terlihat di daftar proses.
 */
async function query(sessionId: string, src: SourceConfig, secrets: SourceSecrets, sql: string): Promise<string[][]> {
  const { prefix } = await dockerAccess(sessionId);
  const mysql = src.engine === 'mysql';
  const [host, port] = src.jump ? ['127.0.0.1', TUNNEL_PORT] : [src.host, src.port];
  const client = [
    mysql ? VERSIONS.mysql : VERSIONS.postgres,
    ...(mysql
      ? ['mysql', '--connect-timeout=10', '-h', host, '-P', String(port), '-u', src.user, '--batch', '--skip-column-names', '-e', sql]
      : ['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-h', host, '-p', String(port), '-U', src.user, '-d', src.database || 'postgres', '-At', '-F', '\t', '-c', sql]),
  ].map((a) => shellQuote(String(a))).join(' ');
  const dbEnv = mysql ? `MYSQL_PWD=${secrets.password}\n` : `PGPASSWORD=${secrets.password}\nPGCONNECT_TIMEOUT=10\n`;
  const gateway = `--add-host ${HOST_GATEWAY}:host-gateway`;

  let script: string;
  let stdin: string;
  if (src.jump) {
    const j = src.jump;
    if (j.auth === 'key' ? !secrets.jumpKey : !secrets.jumpPassword) throw fail(`${j.auth === 'key' ? 'Private key' : 'Password'} jump server belum diisi.`);
    await ensureTunnelImage(sessionId, prefix);
    const name = `serverdeck-tunnel-${randomBytes(6).toString('hex')}`;
    stdin = `${b64([
      `DB_HOST=${src.host}`, `DB_PORT=${src.port}`, `JUMP_HOST=${j.host}`, `JUMP_PORT=${j.port}`, `JUMP_USER=${j.user}`, `JUMP_HOST_KEY=${j.hostKey}`,
      j.auth === 'key' ? `JUMP_KEY=${secrets.jumpKey}` : `JUMP_PASSWORD=${secrets.jumpPassword}`, '',
    ].join('\n'))}\n${b64(dbEnv)}\n`;
    script = `IFS= read -r A; IFS= read -r B
N=${name}
cleanup() { ${prefix} rm -f $N >/dev/null 2>&1; }
trap cleanup EXIT; trap 'exit 1' HUP INT TERM
printf '%s' "$A" | base64 -d | ${prefix} run -d --init --name $N ${gateway} --env-file /dev/stdin ${TUNNEL_IMAGE} sh -c ${shellQuote(TUNNEL_SCRIPT)} >/dev/null || exit 1
i=0
until ${prefix} exec $N nc -z 127.0.0.1 ${TUNNEL_PORT} >/dev/null 2>&1; do
  i=$((i+1))
  if [ $i -gt 25 ] || [ "$(${prefix} inspect -f '{{.State.Running}}' $N 2>/dev/null)" != true ]; then
    echo "@@jump" >&2; ${prefix} logs $N >&2 2>&1; exit 1
  fi
  sleep 1
done
printf '%s' "$B" | base64 -d | ${prefix} run --rm --network container:$N --env-file /dev/stdin ${client}
R=$?
[ $R -eq 0 ] || ${prefix} logs $N 2>&1 | grep -i 'open failed' | tail -n1 >&2
exit $R`;
  } else {
    stdin = dbEnv;
    script = `${prefix} run --rm ${src.network ? `--network ${shellQuote(src.network)}` : ''} ${gateway} --env-file /dev/stdin ${client}`;
  }

  const res = await sh(sessionId, script, 5 * 60_000, stdin);
  if (res.exitCode !== 0) {
    const [before, jumpLog] = res.stderr.split('@@jump\n');
    if (jumpLog !== undefined) throw fail(`Jump server menolak koneksi: ${lastWords(jumpLog) || 'tidak menjawab'}`);
    throw fail(`Database tidak bisa dibaca: ${lastWords(before) || `exit ${res.exitCode}`}`);
  }
  return res.stdout.split('\n').filter(Boolean).map((l) => l.replace(/\r$/, '').split('\t'));
}

function readJump(input: any): JumpServer | undefined {
  if (!input) return undefined;
  return {
    host: reachableHost(String(input.host ?? '')),
    port: Number(input.port) || 22,
    user: String(input.user ?? '').trim(),
    auth: input.auth === 'key' ? 'key' : 'password',
    hostKey: String(input.hostKey ?? '').trim(),
  };
}

function readSource(input: any): SourceConfig {
  const engine = input?.engine === 'mysql' ? 'mysql' : input?.engine === 'sample' ? 'sample' : 'postgres';
  const name = String(input?.name ?? '').trim();
  const tables = (Array.isArray(input?.tables) ? input.tables : []).map((t: any): SourceTable => ({
    name: String(t?.name ?? ''),
    columns: (Array.isArray(t?.columns) ? t.columns : []).map((c: any) => ({ name: String(c?.name ?? ''), type: String(c?.type ?? 'text'), ...(c?.pk ? { pk: true } : {}) })),
    ...(t?.cursor ? { cursor: String(t.cursor) } : {}),
  }));
  if (engine === 'sample') return { name, engine, host: 'lakehouse-db', port: 5432, database: 'source', schema: 'public', user: 'source', tables };
  const database = String(input?.database ?? '').trim();
  const jump = readJump(input?.jump);
  const host = String(input?.host ?? '').trim();
  const container = String(input?.container ?? '').trim();
  if (container && !/^[a-zA-Z0-9][\w.-]*$/.test(container)) throw fail('Nama container tidak valid.');
  return {
    name,
    engine,
    // Di balik jump server, localhost berarti jump server itu sendiri.
    host: jump ? host : reachableHost(host),
    port: Number(input?.port) || (engine === 'mysql' ? 3306 : 5432),
    database,
    schema: engine === 'mysql' ? database : String(input?.schema || 'public').trim(),
    user: String(input?.user ?? '').trim(),
    ...(jump ? { jump } : {
      ...(input?.network ? { network: String(input.network).trim() } : {}),
      ...(container ? { container } : {}),
    }),
    tables,
  };
}

/** Koneksi untuk mencoba database, dengan rahasia yang sudah ditemukan. */
async function openSource(sessionId: string, input: any, project: string, database?: string) {
  const src = readSource(input);
  const errors = sourceErrors(database ? { ...src, database: src.database || database, schema: src.schema || 'public' } : src);
  if (errors.length) throw fail(errors[0]);
  return { src, secrets: await sourceSecrets(sessionId, input, src, await readSaved(sessionId, stackDir(sessionId, project))) };
}

/** Database di server itu, dan skema di database yang dipilih (Postgres). */
export async function browse(sessionId: string, input: any, project: string): Promise<{ databases: string[]; schemas: string[] }> {
  const { src, secrets } = await openSource(sessionId, input, project, 'postgres');
  if (src.engine === 'mysql') {
    const rows = await query(sessionId, src, secrets, "SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') ORDER BY 1");
    return { databases: rows.map((r) => r[0]), schemas: [] };
  }
  const rows = await query(sessionId, src, secrets, `SELECT 'd', datname FROM pg_database WHERE datallowconn AND NOT datistemplate AND has_database_privilege(datname, 'CONNECT')
UNION ALL SELECT 's', nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' AND has_schema_privilege(oid, 'USAGE') ORDER BY 1, 2`);
  const pick = (kind: string) => rows.filter((r) => r[0] === kind).map((r) => r[1]);
  return { databases: pick('d'), schemas: src.database ? pick('s') : [] };
}

export async function readTables(sessionId: string, input: any, project: string): Promise<(SourceTable & { rows: number; suggested?: string; problem?: string })[]> {
  if (input?.engine === 'sample') return SAMPLE_TABLES.map((t) => ({ ...t, rows: t.name === 'orders' ? 5000 : 200, suggested: t.cursor }));
  const { src, secrets } = await openSource(sessionId, input, project);

  // Skema sudah lolos NAME_RE, jadi aman disisipkan sebagai literal.
  const sql = src.engine === 'mysql'
    ? `SELECT c.table_name, c.column_name, LOWER(c.data_type), IF(c.column_key = 'PRI', 1, 0), COALESCE(t.table_rows, 0)
       FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = '${src.schema}' AND t.table_type = 'BASE TABLE' ORDER BY c.table_name, c.ordinal_position`
    : `SELECT r.relname, a.attname, format_type(a.atttypid, NULL),
         CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = r.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) THEN 1 ELSE 0 END,
         GREATEST(r.reltuples, 0)::bigint
       FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace JOIN pg_attribute a ON a.attrelid = r.oid
       WHERE n.nspname = '${src.schema}' AND r.relkind IN ('r', 'p') AND NOT r.relispartition AND a.attnum > 0 AND NOT a.attisdropped
         AND has_table_privilege(r.oid, 'SELECT')
       ORDER BY r.relname, a.attnum`;
  const tables = new Map<string, SourceTable & { rows: number; suggested?: string; problem?: string }>();
  for (const [table, name, type, pk, rows] of await query(sessionId, src, secrets, sql)) {
    if (!type) continue;
    const t = tables.get(table) ?? { name: table, columns: [], rows: Number(rows) || 0 };
    t.columns.push({ name, type: type.toLowerCase(), ...(pk === '1' ? { pk: true } : {}) });
    tables.set(table, t);
  }
  for (const t of tables.values()) {
    t.suggested = suggestCursor(t);
    t.problem = tableProblem(t) || undefined;
  }
  return [...tables.values()];
}

// ---------- Tulis file ----------

export function readConfig(input: any): LakehouseConfig {
  const config: LakehouseConfig = {
    project: String(input?.project ?? '').trim(),
    sources: (Array.isArray(input?.sources) ? input.sources : []).map(readSource),
    bi: input?.bi,
    size: input?.size,
    bind: input?.bind,
    ports: { airflow: Number(input?.ports?.airflow), bi: Number(input?.ports?.bi), trino: Number(input?.ports?.trino) },
    schedule: String(input?.schedule ?? '').trim(),
    timezone: String(input?.timezone ?? '').trim(),
  };
  const errors = validateConfig(config);
  if (errors.length) throw fail(errors.join(' '));
  return config;
}

function newSecrets(): Secrets {
  const secrets = Object.fromEntries(SECRET_KEYS.map((k) => [k, randomBytes(24).toString('hex')])) as Secrets;
  // Fernet: 32 byte base64url dengan padding.
  secrets.AIRFLOW_FERNET_KEY = randomBytes(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  // Metabase mewajibkan huruf dan angka; awalan memastikan keduanya ada.
  secrets.ADMIN_PASSWORD = `Lh7-${randomBytes(12).toString('hex')}`;
  return secrets;
}

function parseEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) values[m[1]] = m[2].replace(/^'([\s\S]*)'$/, '$1').replace(/\\(['\\])/g, '$1');
  }
  return values;
}

async function readEnv(sessionId: string, dir: string) {
  const res = await sh(sessionId, `cat ${shellQuote(`${dir}/.env`)} 2>/dev/null`);
  return res.exitCode === 0 ? parseEnv(res.stdout) : null;
}

interface SavedStack { env: Record<string, string>; config: LakehouseConfig | null }

/** Isian wizard dan rahasia dari pemasangan sebelumnya, bila ada. */
async function readSaved(sessionId: string, dir: string): Promise<SavedStack | null> {
  const env = await readEnv(sessionId, dir);
  if (!env) return null;
  const res = await sh(sessionId, `cat ${shellQuote(`${dir}/${WIZARD_FILE}`)} 2>/dev/null`);
  try {
    const config = JSON.parse(res.stdout);
    return { env, config: Array.isArray(config?.sources) ? config : null };
  } catch {
    return { env, config: null };
  }
}

/** Isian terakhir, untuk mengisi ulang wizard. Tidak berisi password. */
export async function savedConfig(sessionId: string, project: string) {
  return (await readSaved(sessionId, stackDir(sessionId, project)))?.config ?? null;
}

export async function deploy(sessionId: string, input: any) {
  const config = readConfig(input);
  const dir = stackDir(sessionId, config.project);
  const { prefix } = await dockerAccess(sessionId);

  const state = (await sh(sessionId, `D=${shellQuote(dir)}
if [ ! -e "$D" ]; then echo new
elif head -n1 "$D/docker-compose.yml" 2>/dev/null | grep -qxF ${shellQuote(MARKER)}; then echo ours
elif [ -d "$D" ] && [ -z "$(ls -A "$D")" ]; then echo new
else echo foreign; fi`)).stdout.trim();
  if (state !== 'new' && state !== 'ours') throw fail(`Folder ${dir} sudah berisi file lain. Pakai nama stack yang berbeda.`, 409);

  const files = generateFiles(config);
  const saved = await readSaved(sessionId, dir);
  const current = saved?.env;
  // Password database hanya dibaca container saat volume pertama kali dibuat,
  // jadi rahasia yang sudah ada wajib dipertahankan.
  const secrets = newSecrets();
  for (const k of SECRET_KEYS) if (current?.[k]) secrets[k] = current[k];
  const perSource: Record<string, SourceSecrets> = {};
  for (const [i, src] of config.sources.entries()) {
    const own = src.engine === 'sample'
      ? { password: secrets.SAMPLE_DB_PASSWORD, jumpPassword: '', jumpKey: '' }
      : await sourceSecrets(sessionId, input.sources[i], src, saved);
    if (src.jump && !(src.jump.auth === 'key' ? own.jumpKey : own.jumpPassword)) throw fail(`${src.jump.auth === 'key' ? 'Private key' : 'Password'} jump server untuk "${src.name}" belum diisi.`);
    perSource[src.name] = own;
  }
  files['.env'] = envFile(config, secrets, perSource);

  let backup = '';
  if (state === 'ours') {
    // Model dbt atau DAG mungkin sudah disunting: simpan versi lama sebelum menimpa.
    backup = `backups/${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.tgz`;
    const res = await sh(sessionId, `cd ${shellQuote(dir)} && umask 077 && mkdir -p backups && tar czf ${shellQuote(backup)} --exclude=./backups .`);
    if (res.exitCode !== 0) throw fail(`Cadangan file lama gagal dibuat, tidak ada yang diubah: ${res.stderr.trim()}`, 500);
  }

  const folders = [...new Set(Object.keys(files).filter((f) => f.includes('/')).map((f) => f.slice(0, f.lastIndexOf('/'))))];
  const prepare = await sh(sessionId, `umask 022; mkdir -p ${shellQuote(dir)} && cd ${shellQuote(dir)} && mkdir -p ${folders.map(shellQuote).join(' ')}
${state === 'ours' ? 'rm -f dbt/models/staging/stg_*.sql dbt/models/marts/mart_*_daily.sql dbt/models/marts/mart_revenue_by_city.sql\n# Katalog sumber lama; yang ditambahkan sendiri (tanpa penanda) dibiarkan.\ngrep -lxF "# Generated by ServerDeck (data lakehouse)" trino/catalog/*.properties 2>/dev/null | while IFS= read -r f; do rm -f "$f"; done' : ':'}
( umask 077; : >> .env ) && chmod 600 .env`);
  if (prepare.exitCode !== 0) throw fail(`Folder ${dir} tidak bisa disiapkan: ${prepare.stderr.trim()}`, 500);
  for (const [path, content] of Object.entries(files)) await SSHManager.writeFile(sessionId, `${dir}/${path}`, content);
  // Container membaca file ini sebagai user lain (airflow, trino), apa pun umask servernya.
  await sh(sessionId, `cd ${shellQuote(dir)} && chmod 755 . ${folders.map(shellQuote).join(' ')} && chmod 644 ${Object.keys(files).filter((f) => f !== '.env').map(shellQuote).join(' ')}`);

  const check = await sh(sessionId, `cd ${shellQuote(dir)} && ${prefix} compose config --quiet`);
  if (check.exitCode !== 0) throw fail(`docker compose menolak konfigurasi: ${check.stderr.trim()}`, 500);

  return { dir, backup, files: Object.keys(files).sort(), command: `cd ${shellQuote(dir)} && ${prefix.replace(' -n', '')} compose up -d --build --remove-orphans` };
}

// ---------- Status ----------

export async function status(sessionId: string, project: string) {
  const dir = stackDir(sessionId, project);
  const { prefix } = await dockerAccess(sessionId);
  const compose = (await sh(sessionId, `F=${shellQuote(`${dir}/docker-compose.yml`)}; head -n1 "$F" 2>/dev/null | grep -qxF ${shellQuote(MARKER)} && cat "$F"`)).stdout;
  if (!compose) return { installed: false, dir };

  const out = await dockerOk(sessionId, ['ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Label "com.docker.compose.service"}}|{{.State}}|{{.Status}}']);
  const services = out.split('\n').filter(Boolean).map((l) => {
    const [name, state, text] = l.split('|');
    // Service *-init memang selesai lalu keluar dengan kode 0.
    const ok = name.endsWith('-init') ? /^Exited \(0\)/.test(text) : state === 'running' && !/unhealthy|starting/.test(text);
    return { name, state, text, ok };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const port = (inner: number) => Number(compose.match(new RegExp(`"[\\d.]+:(\\d+):${inner}"`))?.[1] || 0);
  const airflowBlock = compose.slice(compose.indexOf('  airflow-apiserver:\n    <<'));
  const bi = /^ {2}superset:$/m.test(compose) ? 'superset' : /^ {2}metabase:$/m.test(compose) ? 'metabase' : 'none';
  return {
    installed: true,
    dir,
    services,
    bi,
    exposed: compose.includes('"0.0.0.0:'),
    ports: {
      airflow: Number(airflowBlock.match(/"[\d.]+:(\d+):8080"/)?.[1] || 0),
      bi: bi === 'superset' ? port(8088) : bi === 'metabase' ? port(3000) : 0,
      trino: Number(compose.match(/"127\.0\.0\.1:(\d+):8080"\n {4}extra_hosts/)?.[1] || 0),
    },
    compose: `cd ${shellQuote(dir)} && ${prefix.replace(' -n', '')} compose`,
  };
}

/** Login Airflow dan BI, hanya saat diminta pengguna. */
export async function credentials(sessionId: string, project: string) {
  const env = await readEnv(sessionId, stackDir(sessionId, project));
  if (!env) throw fail('File .env stack ini tidak ditemukan.', 404);
  return { user: env.ADMIN_USER, email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD };
}

export { generateFiles };
