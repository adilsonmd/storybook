/**
 * server.js — Servidor HTTP simples em Node.js puro (sem frameworks externos).
 * Serve a API REST em /api/* e os arquivos estáticos em /public.
 */

const http = require('node:http');
const path = require('node:path');
const { loadMasterKey } = require('./lib/crypto');
const { openAccounts, AccountError } = require('./lib/accounts');
const { createUserBases } = require('./lib/user-bases');
const { GraphParseError } = require('./lib/graph-parser');
const { createAuthRoutes } = require('./lib/routes-auth');
const {
  HttpError,
  AbortedError,
  setSecurityHeaders,
  sendJson,
  sendError,
  readJsonBody,
  serveStatic,
} = require('./lib/http');

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function handleError(res, method, p, err) {
  if (err instanceof AbortedError) return res.destroy();
  if (err instanceof HttpError) return sendError(res, err.status, err.message, err.code, err.headers);
  if (err instanceof AccountError) return sendError(res, err.status, err.message, err.code);

  // Erros de domínio do store: Error simples (sem código) ou GraphParseError
  if (err instanceof GraphParseError || (err?.constructor === Error && !err.code)) {
    console.error(`[API] ${method} ${p}:`, err.message);
    return sendError(res, 400, err.message || 'Erro ao processar requisição.');
  }

  console.error(`[API] ${method} ${p}: erro inesperado`, err?.code || '', err?.stack || err);
  if (res.headersSent) return res.end();
  return sendError(res, 500, 'Erro interno do servidor.', 'internal_error');
}

async function handleApi(req, res, url, { auth, userBases }) {
  const method = req.method;
  const p = url.pathname;

  try {
    // Healthcheck para deploy em cloud
    if (method === 'GET' && p === '/api/health') {
      return sendJson(res, 200, { ok: true, database: 'sqlite3', format: 'storybook-graph/v1' });
    }

    // Exigir JSON força o preflight do navegador e barra CSRF
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (MUTATING.has(method) && contentType !== 'application/json') {
      return sendError(res, 415, 'Envie o conteúdo como application/json.', 'unsupported_media_type');
    }

    if (await auth.handle(req, res, method, p)) return;

    if (!/^\/api\/(stories|nodes|edges)(\/|$)/.test(p)) {
      return sendError(res, 404, 'Rota da API não encontrada.');
    }
    auth.requireUser(req);

    // Chamar depois de ler o corpo e logo antes do uso: revalida a sessão e
    // nunca reaproveita uma base que o cache possa ter fechado
    const userStore = () => userBases.forUser(auth.requireUser(req).id);

    // Listar histórias
    if (method === 'GET' && p === '/api/stories') {
      return sendJson(res, 200, { stories: userStore().listStories() });
    }

    // Criar nova história
    if (method === 'POST' && p === '/api/stories') {
      const body = await readJsonBody(req);
      const created = userStore().createStory(body);
      return sendJson(res, 201, created);
    }

    // Criar nova história importando um arquivo JSON de grafo completo
    if (method === 'POST' && p === '/api/stories/import-new') {
      const body = await readJsonBody(req);
      const payload = body.graph || body;
      const result = userStore().createStoryFromGraphJson(payload);
      return sendJson(res, 201, result);
    }

    // /api/stories/:id/...
    let match;

    match = p.match(/^\/api\/stories\/(\d+)$/);
    if (match) {
      const storyId = Number(match[1]);
      if (method === 'GET') {
        const story = userStore().getStoryFull(storyId);
        if (!story) return sendError(res, 404, 'História não encontrada.');
        return sendJson(res, 200, story);
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = userStore().updateStory(storyId, body);
        if (!updated) return sendError(res, 404, 'História não encontrada.');
        return sendJson(res, 200, updated);
      }
      if (method === 'DELETE') {
        const ok = userStore().deleteStory(storyId);
        if (!ok) return sendError(res, 404, 'História não encontrada.');
        return sendJson(res, 200, { deleted: true });
      }
    }

    // Exportar grafo JSON da história
    match = p.match(/^\/api\/stories\/(\d+)\/export$/);
    if (match && method === 'GET') {
      const storyId = Number(match[1]);
      const doc = userStore().buildGraphDocument(storyId);
      if (!doc) return sendError(res, 404, 'História não encontrada.');
      const filename = `${doc.story.slug}.graph.json`;
      return sendJson(res, 200, doc, {
        'Content-Disposition': `attachment; filename="${filename}"`,
      });
    }

    // Importar JSON para uma história existente (merge ou replace)
    match = p.match(/^\/api\/stories\/(\d+)\/import$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      const graphPayload = body.graph || body;
      const result = userStore().importGraphIntoStory(storyId, graphPayload, mode);
      return sendJson(res, 200, result);
    }

    // Sincronizar a partir do arquivo em disco data/stories/<slug>.graph.json
    match = p.match(/^\/api\/stories\/(\d+)\/sync-from-file$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const result = userStore().syncStoryFromFile(storyId);
      return sendJson(res, 200, result);
    }

    // Criar nó (evento, personagem, local)
    match = p.match(/^\/api\/stories\/(\d+)\/nodes$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      const node = userStore().createNode(storyId, body);
      return sendJson(res, 201, { node });
    }

    // Reordenar acontecimentos cronologicamente
    match = p.match(/^\/api\/stories\/(\d+)\/reorder-events$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      const store = userStore();
      store.reorderEvents(storyId, body.orderedIds);
      return sendJson(res, 200, store.getStoryFull(storyId));
    }

    // Criar conexão (aresta)
    match = p.match(/^\/api\/stories\/(\d+)\/edges$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      const edge = userStore().createEdge(storyId, body);
      return sendJson(res, 201, { edge });
    }

    // Editar / excluir nó
    match = p.match(/^\/api\/nodes\/(\d+)$/);
    if (match) {
      const nodeId = Number(match[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const node = userStore().updateNode(nodeId, body);
        if (!node) return sendError(res, 404, 'Elemento não encontrado.');
        return sendJson(res, 200, { node });
      }
      if (method === 'DELETE') {
        const ok = userStore().deleteNode(nodeId);
        if (!ok) return sendError(res, 404, 'Elemento não encontrado.');
        return sendJson(res, 200, { deleted: true });
      }
    }

    // Editar / excluir aresta
    match = p.match(/^\/api\/edges\/(\d+)$/);
    if (match) {
      const edgeId = Number(match[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const edge = userStore().updateEdge(edgeId, body);
        if (!edge) return sendError(res, 404, 'Conexão não encontrada.');
        return sendJson(res, 200, { edge });
      }
      if (method === 'DELETE') {
        const ok = userStore().deleteEdge(edgeId);
        if (!ok) return sendError(res, 404, 'Conexão não encontrada.');
        return sendJson(res, 200, { deleted: true });
      }
    }

    return sendError(res, 404, 'Rota da API não encontrada.');
  } catch (err) {
    handleError(res, method, p, err);
  }
}

/** Monta a aplicação sem escutar porta alguma. */
async function createApp({ dataDir, env = process.env } = {}) {
  const dir = path.resolve(dataDir || env.DATA_DIR || path.join(__dirname, 'data'));
  const box = loadMasterKey({ dataDir: dir, env });
  const accounts = openAccounts({ dataDir: dir, crypto: box, env });
  let userBases;
  let admin;
  try {
    userBases = createUserBases({ dataDir: dir });
    admin = await accounts.ensureAdmin();
    userBases.adoptLegacy(admin.adminId);
  } catch (err) {
    userBases?.closeAll();
    accounts.close();
    throw err;
  }

  const context = { auth: createAuthRoutes({ accounts, env }), userBases };

  const server = http.createServer((req, res) => {
    setSecurityHeaders(res, env);
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendError(res, 400, 'Endereço inválido.');
    }

    if (url.pathname.startsWith('/api/')) {
      handleApi(req, res, url, context);
      return;
    }

    serveStatic(req, res, url.pathname);
  });

  let closing;
  function close() {
    closing ??= new Promise((resolve) => {
      const force = setTimeout(() => server.closeAllConnections(), 5000);
      force.unref();
      // server.close só chama de volta depois das requisições em andamento
      server.close(() => {
        clearTimeout(force);
        userBases.closeAll();
        accounts.close();
        resolve();
      });
      server.closeIdleConnections();
    });
    return closing;
  }

  return { server, close, admin, dataDir: dir };
}

async function main() {
  const port = Number(process.env.PORT) || 3000;
  const app = await createApp();

  app.server.listen(port, () => {
    console.log('');
    console.log('  ✦ StoryBook — Crônicas em Grafo');
    console.log(`  Servidor ativo em: http://localhost:${port}`);
    console.log(`  Dados:             ${app.dataDir}`);
    if (app.admin.created) {
      console.log('  Usuário administrador inicial criado.');
      if (app.admin.passwordFile) console.log(`  Senha provisória em: ${app.admin.passwordFile}`);
    }
    console.log('');
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => app.close().then(() => process.exit(0)));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Falha ao iniciar: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { createApp };
