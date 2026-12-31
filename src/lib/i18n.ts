/**
 * Terjemahan antarmuka. Teks di kode tetap berbahasa Indonesia dan menjadi kunci
 * kamus (src/i18n/<bahasa>.json); penerjemah ini mengganti teks yang tampil di
 * halaman, termasuk pesan error dari server.
 *
 * Tidak diterjemahkan: <pre>, <code>, teks ber-class font-mono, dan elemen
 * translate="no" (nama file, container, isi chat). Setelah mengubah teks di
 * kode, jalankan `npm run i18n` untuk melihat terjemahan yang kurang.
 */
type Dict = Record<string, string>;

const loaders = import.meta.glob<{ default: Dict }>(['../i18n/*.json', '!../i18n/source.json']);
const SKIP = 'script, style, svg, pre, code, textarea, .xterm, .hm-md, [translate="no"]';
const INLINE = new Set(['B', 'STRONG', 'I', 'EM', 'CODE', 'A', 'KBD']);
const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];

interface Pattern { re: RegExp; literal: string; to: string; order: number[] }
let exact = new Map<string, string>();
/** Cadangan tanpa spasi: Astro bisa membuang spasi di sekitar tag. */
let squashed = new Map<string, string>();
let patterns: Pattern[] = [];
let cache = new Map<string, string | null>();

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compile(dict: Dict) {
  exact = new Map();
  squashed = new Map();
  patterns = [];
  cache = new Map();
  for (const [key, to] of Object.entries(dict)) {
    const parts = key.split(/\{(\d+)\}/);
    if (parts.length === 1) {
      exact.set(key, to);
      if (key.includes('<0>')) squashed.set(key.replace(/\s/g, ''), to);
      continue;
    }
    const literals = parts.filter((_, i) => i % 2 === 0);
    patterns.push({
      re: new RegExp(`^${parts.map((p, i) => (i % 2 ? '(.*?)' : escapeRe(p))).join('')}$`, 's'),
      literal: literals.reduce((a, b) => (b.length > a.length ? b : a)),
      to,
      order: parts.filter((_, i) => i % 2).map(Number),
    });
  }
  // Pola paling spesifik lebih dulu.
  const weight = (p: Pattern) => p.re.source.length;
  patterns.sort((a, b) => weight(b) - weight(a));
}

/** Terjemahan sebuah teks, atau null bila tidak ada di kamus. */
function lookup(text: string, depth = 0): string | null {
  if (!/\p{L}{2}/u.test(text) || text.length > 1500) return null;
  const direct = exact.get(text) ?? (text.includes('<0>') ? squashed.get(text.replace(/\s/g, '')) : undefined);
  if (direct !== undefined) return direct;
  const cached = cache.get(text);
  if (cached !== undefined) return cached;
  let result: string | null = null;
  if (depth < 4) {
    for (const p of patterns) {
      if (!text.includes(p.literal)) continue;
      const m = text.match(p.re);
      if (!m) continue;
      const values: string[] = [];
      p.order.forEach((n, i) => (values[n] = lookup(m[i + 1], depth + 1) ?? m[i + 1]));
      result = p.to.replace(/\{(\d+)\}/g, (_, n) => values[Number(n)] ?? '');
      break;
    }
    // Beberapa teks digabung saat berjalan: "3 baris · stream berakhir", atau dua kalimat.
    if (result === null) result = join(text, / (?=· )/, ' ', depth) ?? join(text, / · /, ' · ', depth) ?? join(text, /(?<=[.!?]) /, ' ', depth);
  }
  if (cache.size > 5000) cache.clear();
  cache.set(text, result);
  return result;
}

function join(text: string, by: RegExp, glue: string, depth: number): string | null {
  const parts = text.split(by);
  if (parts.length < 2) return null;
  const out = parts.map((p) => lookup(p, depth + 1));
  return out.some((o) => o !== null) ? out.map((o, i) => o ?? parts[i]).join(glue) : null;
}

/** Untuk komponen yang memecah teksnya sendiri (animasi judul). */
export const t = (text: string) => lookup(text) ?? text;

// ---------- Mengganti teks di halaman ----------

interface State { src: string; out: string }
const texts = new WeakMap<Node, State>();
const blocks = new WeakMap<Element, State>();
const attributes = new WeakMap<Element, Record<string, State>>();

/** Teks sumber: bila isinya masih hasil terjemahan kita, pakai aslinya. */
const sourceOf = (current: string, state?: State) => (state && state.out === current ? state.src : current);

function translateText(node: Text) {
  const current = node.data;
  const src = sourceOf(current, texts.get(node));
  const key = norm(src);
  if (!key) return;
  const to = lookup(key);
  const out = to === null ? src : src.match(/^\s*/)![0] + to + src.match(/\s*$/)![0];
  if (to === null && src === current) return;
  texts.set(node, { src, out });
  if (out !== current) node.data = out;
}

function translateAttributes(el: Element) {
  for (const name of ATTRS) {
    const current = el.getAttribute(name);
    if (!current) continue;
    const states = attributes.get(el) ?? {};
    const src = sourceOf(current, states[name]);
    const out = lookup(norm(src)) ?? src;
    if (out === src && src === current) continue;
    states[name] = { src, out };
    attributes.set(el, states);
    if (out !== current) el.setAttribute(name, out);
  }
}

/** "Buka <b>Riwayat</b> dulu" → "Buka <0>Riwayat</0> dulu", supaya urutan kata bisa berubah. */
function serialize(el: Element): string | null {
  let n = 0;
  let hasText = false;
  let out = '';
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node as Text).data;
      if ((node as Text).data.trim()) hasText = true;
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as Element;
      if (!INLINE.has(child.tagName) || child.childElementCount) return null;
      out += `<${n}>${child.textContent}</${n}>`;
      n++;
    }
  }
  return n && hasText ? norm(out) : null;
}

function translateBlock(el: Element): boolean {
  const current = serialize(el);
  if (current === null) return false;
  const src = sourceOf(current, blocks.get(el));
  const to = lookup(src);
  if (to === null && src === current) return false;
  const out = to ?? src;
  if (out !== current) {
    const children = [...el.children];
    const nodes: Node[] = [];
    for (const m of out.matchAll(/<(\d+)>(.*?)<\/\1>|((?:(?!<\d+>).)+)/gs)) {
      if (m[1] === undefined) nodes.push(document.createTextNode(m[3]));
      else {
        const child = children[Number(m[1])];
        if (child.textContent !== m[2]) child.textContent = m[2];
        nodes.push(child);
      }
    }
    el.replaceChildren(...nodes);
  }
  blocks.set(el, { src, out: serialize(el) ?? out });
  return true;
}

function translateTree(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) {
    const parent = root.parentElement;
    if (!parent || parent.closest(SKIP)) return;
    if (INLINE.has(parent.tagName) && parent.parentElement && translateBlock(parent.parentElement)) return;
    if (!translateBlock(parent) && !parent.closest('.font-mono')) translateText(root as Text);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const el = root as Element;
  // Input kode tetap punya placeholder dan title yang perlu diterjemahkan.
  translateAttributes(el);
  if (el.matches(SKIP)) return;
  if (translateBlock(el)) {
    for (const child of el.children) translateAttributes(child);
    return;
  }
  const mono = Boolean(el.closest('.font-mono'));
  for (const node of [...el.childNodes]) {
    if (node.nodeType === Node.ELEMENT_NODE) translateTree(node);
    else if (node.nodeType === Node.TEXT_NODE && !mono) translateText(node as Text);
  }
}

const observer = new MutationObserver((records) => {
  const seen = new Set<Node>();
  for (const r of records) {
    if (r.type === 'childList') for (const node of r.addedNodes) seen.add(node);
    else if (r.type === 'characterData') seen.add(r.target);
    else translateAttributes(r.target as Element);
  }
  for (const node of seen) {
    if (!node.isConnected) continue;
    const parent = node.parentElement;
    if (parent?.closest(SKIP)) continue;
    // Teks baru bisa menjadi bagian kalimat bersama tag di sebelahnya.
    if (parent && translateBlock(parent)) continue;
    translateTree(node);
  }
  // Perubahan yang baru saja kita buat sendiri.
  observer.takeRecords();
});

const root = document.documentElement;
let request = 0;

async function apply() {
  const lang = root.lang;
  const mine = ++request;
  try {
    const load = loaders[`../i18n/${lang}.json`];
    const dict = load ? (await load()).default : {};
    if (mine !== request) return;
    observer.disconnect();
    compile(dict);
    translateTree(root);
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    window.dispatchEvent(new Event('app:lang-ready'));
  } catch (err) {
    console.error('Kamus bahasa gagal dimuat', err);
  } finally {
    root.classList.remove('i18n-loading');
  }
}

window.addEventListener('app:lang', apply);
void apply();
