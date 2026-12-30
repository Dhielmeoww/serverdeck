/** Pengiriman notifikasi ke Telegram dan Discord. */

export type ChannelType = 'telegram' | 'discord';
export interface TelegramConfig { token: string; chatId: string }
export interface DiscordConfig { webhookUrl: string }
export type ChannelConfig = TelegramConfig | DiscordConfig;

export interface Notification {
  kind: 'fire' | 'repeat' | 'resolve' | 'test';
  critical: boolean;
  server: string;
  title: string;
  message: string;
  /** Penyebab yang paling mungkin dan bukti pendukungnya, satu baris per butir. */
  details: string[];
  log?: string;
  durationMs?: number;
}

const TELEGRAM_TOKEN = /^\d{5,}:[\w-]{30,}$/;
const TELEGRAM_CHAT = /^(-?\d{1,20}|@\w{4,})$/;
// Hanya host Discord: kolom ini tidak boleh bisa dipakai memanggil alamat internal.
const DISCORD_WEBHOOK = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/;

export function validateChannel(type: ChannelType, input: any): ChannelConfig {
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { status: 400 });
  };
  if (type === 'telegram') {
    const token = String(input?.token ?? '').trim();
    const chatId = String(input?.chatId ?? '').trim();
    if (!TELEGRAM_TOKEN.test(token)) fail('Token bot Telegram tidak valid. Salin lengkap dari @BotFather.');
    if (!TELEGRAM_CHAT.test(chatId)) fail('Chat ID Telegram tidak valid (contoh: -1001234567890).');
    return { token, chatId };
  }
  if (type === 'discord') {
    const webhookUrl = String(input?.webhookUrl ?? '').trim();
    if (!DISCORD_WEBHOOK.test(webhookUrl)) fail('URL webhook Discord tidak valid (https://discord.com/api/webhooks/…).');
    return { webhookUrl };
  }
  return fail('Jenis channel tidak dikenal.');
}

const duration = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  return m < 60 ? `${m} menit` : m < 1440 ? `${Math.floor(m / 60)} jam ${m % 60} menit` : `${Math.floor(m / 1440)} hari ${Math.floor((m % 1440) / 60)} jam`;
};

function heading(n: Notification): string {
  if (n.kind === 'resolve') return `✅ PULIH: ${n.title}`;
  if (n.kind === 'test') return `🔔 ${n.title}`;
  return `${n.critical ? '🔴' : '🟠'} ${n.kind === 'repeat' ? 'MASIH TERJADI: ' : ''}${n.title}`;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Setiap bagian dipotong sebelum di-escape, jadi tag HTML tidak pernah terpotong. */
export function telegramText(n: Notification): string {
  const lines = [`<b>${escapeHtml(cut(heading(n), 200))}</b>`, `Server: <code>${escapeHtml(cut(n.server, 200))}</code>`, escapeHtml(cut(n.message, 500))];
  if (n.durationMs) lines.push(`Berlangsung: ${duration(n.durationMs)}`);
  if (n.details.length) lines.push('', ...n.details.slice(0, 12).map((d) => `• ${escapeHtml(cut(d, 160))}`));
  if (n.log) lines.push('', `<pre>${escapeHtml(cut(n.log, 700))}</pre>`);
  return lines.join('\n');
}

export function discordBody(n: Notification) {
  const color = n.kind === 'resolve' ? 0x1b7a5c : n.kind === 'test' ? 0x64748b : n.critical ? 0xd03b3b : 0xf59e0b;
  // Backtick di log diganti supaya tidak menutup blok kode.
  const log = n.log ? `\n\`\`\`\n${cut(n.log, 900).replace(/`/g, "'")}\n\`\`\`` : '';
  return {
    username: 'ServerDeck',
    // Nama container atau isi log tidak boleh bisa me-mention @everyone.
    allowed_mentions: { parse: [] },
    embeds: [{
      title: cut(heading(n), 250),
      description: `${cut(n.message, 500)}${n.details.length ? `\n\n${n.details.slice(0, 12).map((d) => `• ${cut(d, 160)}`).join('\n')}` : ''}${log}`,
      color,
      fields: [
        { name: 'Server', value: cut(n.server, 200), inline: true },
        ...(n.durationMs ? [{ name: 'Berlangsung', value: duration(n.durationMs), inline: true }] : []),
      ],
      timestamp: new Date().toISOString(),
    }],
  };
}

async function post(url: string, body: unknown, label: string): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err: any) {
    // Jangan teruskan pesan asli: bisa memuat URL yang berisi token.
    throw new Error(`${label} tidak bisa dihubungi (${err?.name === 'TimeoutError' ? 'timeout' : err?.cause?.code || 'gagal terhubung'}).`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const error = new Error(`${label} menolak pesan (${res.status}): ${String(data?.description || data?.message || 'tanpa keterangan').slice(0, 200)}`);
    const retry = Number(data?.parameters?.retry_after ?? data?.retry_after);
    throw Object.assign(error, res.status === 429 && retry ? { retryAfter: retry } : {});
  }
  return data;
}

const telegramApi = (token: string, method: string) => `https://api.telegram.org/bot${token}/${method}`;

export async function send(type: ChannelType, config: ChannelConfig, n: Notification): Promise<void> {
  const attempt = () => {
    if (type === 'telegram') {
      const { token, chatId } = config as TelegramConfig;
      return post(telegramApi(token, 'sendMessage'), { chat_id: chatId, text: telegramText(n), parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, 'Telegram');
    }
    return post((config as DiscordConfig).webhookUrl, discordBody(n), 'Discord');
  };
  try {
    await attempt();
  } catch (err: any) {
    // Batas laju: tunggu sesuai permintaan layanan, lalu coba sekali lagi.
    if (!err?.retryAfter || err.retryAfter > 30) throw err;
    await new Promise((r) => setTimeout(r, err.retryAfter * 1000 + 250));
    await attempt();
  }
}

/** Chat yang baru mengirim pesan ke bot, supaya pengguna tidak perlu mencari chat ID manual. */
export async function telegramChats(token: string): Promise<{ id: string; name: string }[]> {
  if (!TELEGRAM_TOKEN.test(token)) throw Object.assign(new Error('Token bot Telegram tidak valid.'), { status: 400 });
  const data = await post(telegramApi(token, 'getUpdates'), { limit: 100, timeout: 0 }, 'Telegram');
  const chats = new Map<string, string>();
  for (const u of data?.result ?? []) {
    const chat = (u.message ?? u.channel_post ?? u.my_chat_member ?? u.edited_message)?.chat;
    if (chat?.id) chats.set(String(chat.id), chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id));
  }
  return [...chats].map(([id, name]) => ({ id, name }));
}
