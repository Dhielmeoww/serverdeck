/**
 * Kumpulkan teks antarmuka dari kode ke src/i18n/source.json, lalu laporkan
 * terjemahan yang kurang atau rusak. Jalankan setelah mengubah teks:
 *   npm run i18n
 * Kunci = teks sumber. {0} = nilai yang disisipkan, <0>…</0> = tag seperti <b>.
 */
import { readFileSync, writeFileSync, existsSync, globSync } from 'node:fs';
import ts from 'typescript';

const LANGS = ['en', 'ja', 'zh', 'ko'];
// File untuk server tujuan, bukan antarmuka.
const SKIP = /templates\.ts$|reactbits\/(?!Hermes)|lib\/mcp\/tools\.ts$|pages\/mcp\.ts$|lib\/i18n|monitor\/notify\.ts$|middleware\.ts$|lib\/headers\.ts$|security-alert\.ts$/;
const INLINE = new Set(['b', 'strong', 'i', 'em', 'code', 'a', 'kbd']);
const ATTRS = new Set(['placeholder', 'title', 'aria-label', 'alt', 'subtitle', 'label', 'text', 'doneLabel']);
const found = new Map();
const norm = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

// Bukan teks antarmuka, atau sama di semua bahasa.
const CODE = /="|^(AND (kind|username)|WHERE owner|COALESCE|hermes|sudo|npm|curl|echo|find|test|trap|printf|powershell|systemctl|git pull|ssh|exit|NO_COLOR|H=|Bearer|Write-|Set-Location|attachment|text\/plain|mx-auto|-----|<!DOCTYPE|"JetBrains|\$1|exit code|container \{|[a-z]+:opacity)|^(\/path|bastion|nginx:|index\.js|file\.txt)/;
const SAME = new Set(`Docker|Shell|bash|sh|ash|zsh|docker inspect|Hermes|Hermes Agent|PostgreSQL|MySQL / MariaDB|hr|Superset|Metabase|Airflow|ServerDeck|Claude Code|Claude Desktop|Cursor|VS Code|Linux|Windows|Telegram|Discord|CPU|RAM|Docker Compose|NAMA|host|root|UTF-8|HTML5|Ctrl + S|App|Hello World|HTTP {0}|Docker {0}|Chat {0}|Webhook {0}|{0} ms|{0} CPU|% core|· gw {0}|· chmod {0}|alias: {0}|sudo ·|Bahasa Indonesia|English|disabled|disable|dismiss|disks|JSON|npm ci|{0} · ServerDeck|TTY (-t)|Network I/O|Block I/O|1. Lewat container (sqlite3)_|Edge|Opera|Chrome|Firefox|Safari|Mac OS X|<0>IP Geolocation by DB-IP</0> · <1>Route Views</1>`.split('|'));

function add(raw, file, sure) {
  let n = 0;
  // Sisipan yang menempel di depan huruf adalah ikon, bukan bagian kalimat.
  const key = norm(norm(raw).replace(/^(\uE000\s*)+(?=\p{L})/u, (m) => (/\s$/.test(m) ? '\uE000 ' : '')).replace(/^\uE000+(?=\uE000)/, '').replace(/\uE000/g, () => `{${n++}}`));
  if (CODE.test(key) || SAME.has(key)) return;
  const words = key.replace(/<\/?\d+>|\{\d+\}/g, ' ');
  if (!/\p{L}{2,}/u.test(words) || key.length > 900) return;
  // Kata atau potongan huruf kecil yang jelas berbahasa Indonesia.
  const indonesian = /^[(\p{L}][\p{L}\s().-]*$/u.test(key) && /(^|\s|\()((di-?|ber|ter|men|mem|meng|pem|peng)[a-z]{3,}|yang|dan|tidak|belum|untuk|dari|versi|lama|baru|baris|kolom|sedang|hanya)(\s|\)|$)/.test(key) && !/^(dir\w*|discord|terminal|mem\w{0,4}|member|men[tu]\w*|dimension|diff\w*|digest|different|terminated|termination)$/.test(key);
  if (!sure && !indonesian) {
    // String biasa di kode: ambil yang berbentuk kalimat atau label, buang yang berbentuk kode.
    if (/^[a-z0-9_.:/#?&=@%{}$|*,\\-]+$/i.test(key) && !/^[A-Z][a-z]+(…|\.)?$/.test(key)) return;
    if (/[;{}]\s*$|=>|\$\(|\|\||&&|^\s*[-.#[(]|\\[a-z]|__|\d(px|rem|vh)\b|^(SELECT|INSERT|UPDATE|DELETE|CREATE|PRAGMA|VACUUM|DROP|ALTER)\b|2>|\bsudo -|^[MLQ]\{|%\{|--\w|^(export|cd|docker|bg-|text-|border|flex|inline|size-|mt-|w-|h-|hover:|absolute|relative|grid|block|rounded|px-|font-|badge|btn|card)\b/.test(words)) return;
    if (!/\s/.test(key) && !/^[A-Z\p{Lu}][\p{L}]+(…|\.)?$/u.test(key)) return;
    if (/^[a-z-]+( [a-z0-9[\]:/.-]+)*$/.test(key) && /[-:[\]/]/.test(key)) return;
  }
  if (!found.has(key)) found.set(key, new Set());
  found.get(key).add(file.replace(/^src\//, ''));
}

/** HTML di dalam template string. Nilai sisipan sudah menjadi \uE000. */
function html(src, file) {
  src = src.replace(/<(pre|script|style|svg)\b[\s\S]*?<\/\1>/g, '\uE001').replace(/<!--[\s\S]*?-->/g, '');
  for (const m of src.matchAll(/\s([a-z-]+)="([^"]*)"/g)) if (ATTRS.has(m[1])) add(m[2], file, true);
  let buf = '', n = 0; const open = [];
  const flush = () => {
    // Satu elemen saja tanpa teks di luarnya: kuncinya isi elemen itu.
    const only = buf.trim().match(/^<(\d+)>([^<]*)<\/\1>$/);
    if (only) add(only[2], file, true); else if (/<\d/.test(buf) && open.length) for (const t of buf.split(/<\/?\d+>/)) add(t, file, true); else add(buf, file, true);
    buf = ''; n = 0; open.length = 0;
  };
  for (const part of src.split(/(<\/?[a-z][^<>]*>|\uE001)/i)) {
    const tag = part.match(/^<(\/?)([a-z][a-z0-9]*)/i);
    if (part === '\uE001') flush();
    else if (!tag) buf += part;
    else if (!INLINE.has(tag[2].toLowerCase())) flush();
    else if (tag[1]) { if (open.length) buf += `</${open.pop()}>`; else flush(); }
    else { open.push(n); buf += `<${n++}>`; }
  }
  flush();
}

function literal(text, file) {
  if (/<\/?[a-z][^<>]*>/i.test(text)) html(text, file);
  else for (const line of /\n/.test(text) ? [] : [text]) add(line, file, false);
}

const skipParent = (node) => {
  const p = node.parent;
  if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isLiteralTypeNode(p) || ts.isElementAccessExpression(p) || ts.isCaseClause(p)) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(p.operatorToken.kind)) return true;
  if (ts.isCallExpression(p) && /(^|\.)(exec\w*|run|querySelector\w*|getElementById|addEventListener|prepare|includes|startsWith|endsWith|closest|setAttribute|getItem|setItem|header|get|set|error|log|warn|\$)$/.test(p.expression.getText()) && !/toast|showToast/i.test(p.expression.getText())) return !/^(new )?\w*Error$/.test(p.expression.getText());
  return false;
};

/** Tag yang isinya cukup sederhana untuk menjadi bagian kalimat induknya. */
const simpleInline = (c) => ts.isJsxElement(c) && INLINE.has(c.openingElement.tagName.getText()) && c.children.every((x) => ts.isJsxText(x) || (ts.isJsxExpression(x) && x.expression && (ts.isStringLiteral(x.expression) || /^[\w.]+$/.test(x.expression.getText()))));

function jsxText(children, file) {
  let buf = '', n = 0;
  const flush = () => {
    // Hanya tag tanpa teks di antaranya: bukan satu kalimat.
    if (!buf.replace(/<(\d+)>[^<]*<\/\1>/g, '').trim()) for (const m of buf.matchAll(/<(\d+)>([^<]*)<\/\1>/g)) add(m[2], file, true);
    else add(buf, file, true);
    buf = ''; n = 0;
  };
  for (const c of children) {
    if (ts.isJsxText(c)) buf += c.text;
    else if (ts.isJsxExpression(c)) {
      const e = c.expression;
      if (!e) continue;
      if (ts.isStringLiteral(e)) buf += e.text;
      else if (/^[\w.?()[\]!]+$/.test(e.getText())) buf += '\uE000';
      else flush();
    } else if (simpleInline(c)) {
      const i = n++;
      buf += `<${i}>${c.children.map((x) => (ts.isJsxText(x) ? x.text : ts.isStringLiteral(x.expression) ? x.expression.text : '\uE000')).join('')}</${i}>`;
    } else flush();
  }
  flush();
}

function code(source, file, jsx) {
  const root = ts.createSourceFile(jsx ? 'x.tsx' : 'x.ts', source, ts.ScriptTarget.Latest, true, jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName.getText() : '';
      if (tag === 'pre' || tag === 'svg') return;
      if (!simpleInline(node) || !node.parent || !ts.isJsxElement(node.parent)) jsxText(node.children, file);
    }
    if (ts.isJsxAttribute(node)) {
      if (ATTRS.has(node.name.getText()) && node.initializer && ts.isStringLiteral(node.initializer)) add(node.initializer.text, file, true);
      if (/^(class|className|d|style|viewBox)/.test(node.name.getText())) return;
      if (node.initializer && ts.isStringLiteral(node.initializer)) return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) { if (!skipParent(node)) literal(node.text, file); return; }
    if (ts.isTemplateExpression(node) && !skipParent(node)) literal(node.head.text + node.templateSpans.map((s) => '\uE000' + s.literal.text).join(''), file);
    ts.forEachChild(node, visit);
  };
  visit(root);
}

for (const path of globSync('src/**/*.{ts,tsx,astro}').map((f) => f.replace(/\\/g, '/')).sort()) {
  if (SKIP.test(path)) continue;
  let src = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  if (!path.endsWith('.astro')) { code(src, path, path.endsWith('.tsx')); continue; }
  const front = src.match(/^---\n([\s\S]*?)\n---\n/);
  if (front) { code(front[1], path, false); src = src.slice(front[0].length); }
  src = src.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/g, (_, body) => { code(body, path, false); return ''; })
    .replace(/<style\b[\s\S]*?<\/style>|<!doctype[^>]*>|<!--[\s\S]*?-->/gi, '').replace(/<(meta|link|input|br|hr|img)\b((?:[^>{]|\{[^}]*\})*?)\/?>/g, '<$1$2/>');
  code(`<>${src}</>`, path, true);
}

const keys = [...found.keys()].sort((a, b) => [...found.get(a)][0].localeCompare([...found.get(b)][0]) || 0);
writeFileSync('src/i18n/source.json', JSON.stringify(Object.fromEntries(keys.map((k) => [k, [...found.get(k)].join(', ')])), null, 1) + '\n');
console.log(`${keys.length} teks`);

const marks = (s) => (s.match(/<\/?\d+>|\{\d+\}/g) ?? []).sort().join();
let bad = 0;
for (const lang of LANGS) {
  const file = `src/i18n/${lang}.json`;
  const dict = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const missing = keys.filter((k) => !(k in dict));
  const broken = Object.keys(dict).filter((k) => marks(k) !== marks(dict[k]));
  bad += missing.length + broken.length;
  console.log(`${lang}: ${missing.length} belum diterjemahkan, ${broken.length} penanda {0}/<0> tidak cocok`);
  for (const k of [...missing.slice(0, 15), ...broken]) console.log('   ', JSON.stringify(k));
}
if (process.argv.includes('--check') && bad) process.exit(1);
