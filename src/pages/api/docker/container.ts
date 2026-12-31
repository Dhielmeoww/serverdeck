import { atLeast, need } from '../../../lib/access';
import { dockerRoute } from '../../../lib/docker-api';
import { containerStats, DockerError, inspectContainer, specFromContainer } from '../../../lib/docker';

export const prerender = false;

/** ?id=...&view=inspect | stats | spec */
export const GET = dockerRoute(async (sessionId, context) => {
  const id = context.url.searchParams.get('id') || '';
  const view = context.url.searchParams.get('view') || 'inspect';
  if (view === 'inspect') {
    const inspect = await inspectContainer(sessionId, id);
    if (atLeast(context, 'operator')) return { inspect };
    // Environment dan argumen container sering berisi password: "hanya lihat" cukup nama dan status.
    const { Status, ExitCode, Health } = inspect.State ?? {};
    return { inspect: { Id: inspect.Id, Name: inspect.Name, State: { Status, ExitCode, Health: Health && { Status: Health.Status } }, Config: { Image: inspect.Config?.Image } } };
  }
  if (view === 'stats') return { stats: await containerStats(sessionId, id) };
  need(context, 'operator');
  if (view === 'spec') return await specFromContainer(sessionId, id);
  throw new DockerError(`View tidak dikenal: ${view}`, 400);
});
