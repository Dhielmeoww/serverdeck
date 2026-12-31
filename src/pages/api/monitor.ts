import type { APIContext } from 'astro';
import { atLeast, need } from '../../lib/access';
import { mayUseServer } from '../../lib/users';
import { dbRoute, readBody } from '../../lib/db-api';
import { listConnections } from '../../lib/db';
import { checkNow, dismissIncident, syncMonitor, targetStatus, testChannel } from '../../lib/monitor/engine';
import { telegramChats, validateChannel } from '../../lib/monitor/notify';
import { DEFAULT_CONFIG, normalizeConfig } from '../../lib/monitor/rules';
import * as store from '../../lib/monitor/store';

export const prerender = false;

const allowed = (context: APIContext, id: string) => mayUseServer(context.locals.account, id);
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });

/**
 *   (tanpa parameter)             server yang dipantau, koneksi yang bisa ditambahkan, channel
 *   ?target=<id>&hours=24         riwayat metrik dan insiden satu server
 */
export const GET = dbRoute((context) => {
  const id = context.url.searchParams.get('target');
  if (id) {
    const target = store.getTarget(id);
    if (!target || !allowed(context, id)) throw bad('Server ini tidak dipantau.', 404);
    const hours = Math.min(168, Math.max(1, Number(context.url.searchParams.get('hours')) || 24));
    return { history: store.history(id, hours), incidents: store.listIncidents(id) };
  }
  const targets = store.listTargets().filter((t) => allowed(context, t.id));
  return {
    targets: targets.map(({ baseline: _baseline, ...t }) => ({ ...t, status: targetStatus(t.id), open: store.openIncidents(t.id).length })),
    connections: listConnections().filter((c) => allowed(context, c.id)).map((c) => ({ id: c.id, name: c.name, host: c.host, username: c.username, hasSecret: c.hasSecret })),
    channels: atLeast(context, 'admin') ? store.listChannels() : [],
    defaults: DEFAULT_CONFIG,
  };
});

/**
 *   { action: 'save-target', id, enabled?, config? }   mulai / ubah pemantauan
 *   { action: 'remove-target', id }                    berhenti dan hapus riwayatnya
 *   { action: 'check', id }                            periksa sekarang
 *   { action: 'dismiss', id, rule, subject }           tutup insiden secara manual
 *   { action: 'telegram-chats', token }                chat yang pernah mengirim pesan ke bot
 *   { action: 'add-channel', type, name, config } → uji kirim langsung
 *   { action: 'toggle-channel' | 'delete-channel' | 'test-channel', id, enabled? }
 */
export const POST = dbRoute(async (context) => {
  const body = await readBody(context);
  const id = String(body.id ?? '');
  // Operator boleh memeriksa ulang dan menutup insiden di servernya; sisanya pengaturan bersama.
  if (!['check', 'dismiss'].includes(body.action)) need(context, 'admin');
  else if (!allowed(context, id)) throw bad('Server ini tidak dipantau.', 404);

  switch (body.action) {
    case 'save-target': {
      const conn = listConnections().find((c) => c.id === id);
      if (!conn) throw bad('Koneksi tersimpan tidak ditemukan.', 404);
      if (!conn.hasSecret) throw bad('Koneksi ini tidak menyimpan password atau key, jadi tidak bisa dipantau di latar belakang.');
      const existing = store.getTarget(id);
      store.saveTarget(id, body.enabled === undefined ? (existing?.enabled ?? true) : Boolean(body.enabled), normalizeConfig(body.config ?? existing?.config));
      syncMonitor();
      return {};
    }
    case 'remove-target':
      store.removeTarget(id);
      syncMonitor();
      return {};
    case 'check':
      await checkNow(id);
      return { status: targetStatus(id) };
    case 'dismiss':
      dismissIncident(id, String(body.rule ?? ''), String(body.subject ?? ''));
      return {};
    case 'telegram-chats':
      return { chats: await telegramChats(String(body.token ?? '').trim()) };
    case 'add-channel': {
      const type = body.type === 'discord' ? 'discord' : 'telegram';
      const channel = store.addChannel(type, String(body.name ?? ''), validateChannel(type, body.config));
      try {
        await testChannel(channel);
      } catch (err) {
        // Channel yang tidak bisa mengirim tidak disimpan: lebih baik gagal sekarang.
        store.deleteChannel(channel);
        throw err;
      }
      return { id: channel };
    }
    case 'toggle-channel':
      store.setChannelEnabled(id, Boolean(body.enabled));
      return {};
    case 'delete-channel':
      store.deleteChannel(id);
      return {};
    case 'test-channel':
      await testChannel(id);
      return {};
    default:
      throw bad(`Aksi tidak dikenal: ${body.action}`);
  }
});
