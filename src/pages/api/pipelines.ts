import { dbRoute, readBody } from '../../lib/db-api';
import type { APIContext } from 'astro';
import { atLeast } from '../../lib/access';
import { OWNER } from '../../lib/users';
import { deletePipeline, listPipelines, pipelineOwner, upsertPipeline, type StoredPipeline } from '../../lib/db';

export const prerender = false;

/** Admin melihat semua pipeline; akun lain hanya miliknya. */
const ownOnly = (context: APIContext) => (atLeast(context, 'admin') ? undefined : context.locals.account?.id);

function assertOwner(context: APIContext, id: string) {
  const mine = ownOnly(context);
  const owner = pipelineOwner(id);
  if (mine && owner && owner !== mine) throw Object.assign(new Error('Pipeline ini milik akun lain.'), { status: 403 });
}

export const GET = dbRoute((context) => ({ pipelines: listPipelines(ownOnly(context)) }));

/**
 *   { action: 'save', pipeline }        simpan / perbarui satu pipeline
 *   { action: 'import', pipelines: [] } simpan banyak sekaligus (pindah dari browser)
 *   { action: 'delete', id }
 */
export const POST = dbRoute(async (context) => {
  const body = await readBody(context);
  const owner = context.locals.account?.id ?? OWNER;
  const valid = (p: any): p is StoredPipeline => p && typeof p.id === 'string' && /^[\w-]{4,64}$/.test(p.id) && Array.isArray(p.steps)
    && p.steps.every((s: any) => s && typeof s.id === 'string' && /^[\w-]{1,64}$/.test(s.id));

  if (body.action === 'save') {
    if (!valid(body.pipeline)) throw Object.assign(new Error('Data pipeline tidak valid'), { status: 400 });
    assertOwner(context, body.pipeline.id);
    upsertPipeline(body.pipeline, owner);
    return {};
  }
  if (body.action === 'import') {
    const list = (Array.isArray(body.pipelines) ? body.pipelines : []).filter(valid);
    for (const p of list) assertOwner(context, p.id);
    for (const p of list) upsertPipeline(p, owner);
    return { imported: list.length };
  }
  if (body.action === 'delete') {
    assertOwner(context, String(body.id ?? ''));
    deletePipeline(String(body.id ?? ''));
    return {};
  }
  throw Object.assign(new Error(`Aksi tidak dikenal: ${body.action}`), { status: 400 });
});
