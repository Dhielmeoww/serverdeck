import { body, dockerRoute } from '../../lib/docker-api';
import { DockerError } from '../../lib/docker';
import { browse, credentials, deploy, detectDatabases, generateFiles, preflight, readConfig, readTables, savedConfig, scanJump, status } from '../../lib/lakehouse/server';

export const prerender = false;

/** ?project=lakehouse → status stack, kapasitas server, dan database yang ditemukan. */
export const GET = dockerRoute(async (sessionId, context) => {
  const project = context.url.searchParams.get('project') || 'lakehouse';
  const stack = await status(sessionId, project);
  if (context.url.searchParams.get('view') === 'status') return { stack };
  const [server, databases, config] = await Promise.all([preflight(sessionId), detectDatabases(sessionId, project), savedConfig(sessionId, project)]);
  return { stack, server, databases, config };
});

/**
 *   { action: 'scan-jump', jump }    host key jump server untuk disetujui
 *   { action: 'browse', source }     daftar database dan skema
 *   { action: 'tables', source }     baca tabel dan kolom database sumber
 *   { action: 'preview', config }    isi file yang akan ditulis (tanpa .env)
 *   { action: 'deploy', config }     tulis file ke server, kembalikan perintah untuk terminal
 *   { action: 'credentials', project }
 */
export const POST = dockerRoute(async (sessionId, context) => {
  const input = await body(context);
  switch (input.action) {
    case 'scan-jump':
      return scanJump(sessionId, input.jump);
    case 'browse':
      return browse(sessionId, input.source, String(input.project || 'lakehouse'));
    case 'tables':
      return { tables: await readTables(sessionId, input.source, String(input.project || 'lakehouse')) };
    case 'preview':
      return { files: generateFiles(readConfig(input.config)) };
    case 'deploy':
      return { result: await deploy(sessionId, input.config) };
    case 'credentials':
      return { login: await credentials(sessionId, String(input.project ?? '')) };
    default:
      throw new DockerError(`Aksi tidak dikenal: ${input.action}`, 400);
  }
});
