/**
 * server.js — Servidor HTTP simples em Node.js puro (sem frameworks externos).
 * Serve a API REST em /api/* e os arquivos estáticos em /public.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const store = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message) {
  sendJson(res, statusCode, { error: message });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 10 * 1024 * 1024; // 10 MB

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(new Error('Corpo da requisição excede 10 MB.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON inválido no corpo da requisição.'));
      }
    });

    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(requested).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Acesso negado');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Arquivo não encontrado');
      } else {
        res.writeHead(500);
        res.end('Erro interno ao ler arquivo');
      }
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

async function handleApi(req, res, url) {
  const method = req.method;
  const p = url.pathname;

  try {
    // Healthcheck para deploy em cloud
    if (method === 'GET' && p === '/api/health') {
      return sendJson(res, 200, { ok: true, database: 'sqlite3', format: 'storybook-graph/v1' });
    }

    // Listar histórias
    if (method === 'GET' && p === '/api/stories') {
      return sendJson(res, 200, { stories: store.listStories() });
    }

    // Criar nova história
    if (method === 'POST' && p === '/api/stories') {
      const body = await readJsonBody(req);
      const created = store.createStory(body);
      return sendJson(res, 201, created);
    }

    // Criar nova história importando um arquivo JSON de grafo completo
    if (method === 'POST' && p === '/api/stories/import-new') {
      const body = await readJsonBody(req);
      const payload = body.graph || body;
      const result = store.createStoryFromGraphJson(payload);
      return sendJson(res, 201, result);
    }

    // /api/stories/:id/...
    let match;

    match = p.match(/^\/api\/stories\/(\d+)$/);
    if (match) {
      const storyId = Number(match[1]);
      if (method === 'GET') {
        const story = store.getStoryFull(storyId);
        if (!story) return sendError(res, 404, 'História não encontrada.');
        return sendJson(res, 200, story);
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = store.updateStory(storyId, body);
        if (!updated) return sendError(res, 404, 'História não encontrada.');
        return sendJson(res, 200, updated);
      }
      if (method === 'DELETE') {
        const ok = store.deleteStory(storyId);
        if (!ok) return sendError(res, 404, 'História não encontrada.');
        return sendJson(res, 200, { deleted: true });
      }
    }

    // Exportar grafo JSON da história
    match = p.match(/^\/api\/stories\/(\d+)\/export$/);
    if (match && method === 'GET') {
      const storyId = Number(match[1]);
      const doc = store.buildGraphDocument(storyId);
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
      const result = store.importGraphIntoStory(storyId, graphPayload, mode);
      return sendJson(res, 200, result);
    }

    // Sincronizar a partir do arquivo em disco data/stories/<slug>.graph.json
    match = p.match(/^\/api\/stories\/(\d+)\/sync-from-file$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const result = store.syncStoryFromFile(storyId);
      return sendJson(res, 200, result);
    }

    // Criar nó (evento, personagem, local)
    match = p.match(/^\/api\/stories\/(\d+)\/nodes$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      const node = store.createNode(storyId, body);
      return sendJson(res, 201, { node });
    }

    // Reordenar acontecimentos cronologicamente
    match = p.match(/^\/api\/stories\/(\d+)\/reorder-events$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      store.reorderEvents(storyId, body.orderedIds);
      return sendJson(res, 200, store.getStoryFull(storyId));
    }

    // Criar conexão (aresta)
    match = p.match(/^\/api\/stories\/(\d+)\/edges$/);
    if (match && method === 'POST') {
      const storyId = Number(match[1]);
      const body = await readJsonBody(req);
      const edge = store.createEdge(storyId, body);
      return sendJson(res, 201, { edge });
    }

    // Editar / excluir nó
    match = p.match(/^\/api\/nodes\/(\d+)$/);
    if (match) {
      const nodeId = Number(match[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const node = store.updateNode(nodeId, body);
        if (!node) return sendError(res, 404, 'Elemento não encontrado.');
        return sendJson(res, 200, { node });
      }
      if (method === 'DELETE') {
        const ok = store.deleteNode(nodeId);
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
        const edge = store.updateEdge(edgeId, body);
        if (!edge) return sendError(res, 404, 'Conexão não encontrada.');
        return sendJson(res, 200, { edge });
      }
      if (method === 'DELETE') {
        const ok = store.deleteEdge(edgeId);
        if (!ok) return sendError(res, 404, 'Conexão não encontrada.');
        return sendJson(res, 200, { deleted: true });
      }
    }

    return sendError(res, 404, 'Rota da API não encontrada.');
  } catch (err) {
    console.error(`[API] ${method} ${p}:`, err.message);
    return sendError(res, 400, err.message || 'Erro ao processar requisição.');
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url);
    return;
  }

  serveStatic(req, res, url.pathname);
});

server.listen(PORT, () => {
  console.log('');
  console.log('  ✦ StoryBook — Crônicas em Grafo');
  console.log(`  Servidor ativo em: http://localhost:${PORT}`);
  console.log(`  Banco SQLite3:     ${store.DB_PATH}`);
  console.log(`  Arquivos de grafo: ${store.STORIES_JSON_DIR}`);
  console.log('');
});
