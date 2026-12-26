/**
 * Regressão: histórias, nós, arestas e JSON precisam se comportar como na versão
 * sem login. Os valores esperados (inclusive GOLDEN) foram obtidos rodando esta
 * mesma sequência contra o servidor antigo.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

const GOLDEN = 'e0cc1ae80cdd94509452438e00f0be23d2bb5f65998208af9511e66216243046';

const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;
const normalize = (text) =>
  text.replace(ISO, '<TS>').replace(/data\/users\/[0-9a-f-]{36}\/stories/g, 'data/stories');

/**
 * `call(method, url, body, raw)` devolve { status, headers, body };
 * `storiesDir()` é a pasta dos espelhos JSON do usuário.
 */
async function sequence(call, storiesDir) {
  const transcript = [];
  const mirrors = () =>
    fs.readdirSync(storiesDir()).sort()
      .map((f) => `${f}\n${normalize(fs.readFileSync(path.join(storiesDir(), f), 'utf8'))}`)
      .join('');

  async function run(method, url, body, raw) {
    const r = await call(method, url, body, raw);
    const copy = r.body && structuredClone(r.body);
    if (copy?.stats) delete copy.stats.warnings; // novidade da versão com login
    // a ordem da lista depende do relógio; é verificada à parte
    copy?.stories?.sort((a, b) => a.id - b.id);
    transcript.push(
      `${method} ${url} ${r.status} ${r.headers.get('content-disposition') || ''}`,
      normalize(JSON.stringify(copy))
    );
    if (method !== 'GET') transcript.push(mirrors());
    return r;
  }

  // exemplo inicial
  let r = await run('GET', '/api/stories');
  assert.deepStrictEqual(r.body.stories.map((s) => [s.id, s.slug, s.counts]), [
    [1, 'o-farol-de-mare-baixa', { events: 4, characters: 3, locations: 3, edges: 12 }],
  ]);
  await run('GET', '/api/stories/1');

  // histórias
  const title = 'Ação e Emoção: à beira do Çéu!';
  for (const slug of ['acao-e-emocao-a-beira-do-ceu', 'acao-e-emocao-a-beira-do-ceu-2']) {
    r = await run('POST', '/api/stories', { title, subtitle: '  sub  ', author: 'Ádila 🎭' });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(r.body.story.slug, slug);
  }
  r = await run('POST', '/api/stories', { title: '   ' });
  assert.deepStrictEqual([r.status, r.body.error], [400, 'O título da história é obrigatório.']);
  r = await run('PUT', '/api/stories/2', { title: 'Novo Título', genre: 'g' });
  assert.deepStrictEqual([r.body.story.slug, r.body.story.title], ['acao-e-emocao-a-beira-do-ceu', 'Novo Título']);
  await run('PUT', '/api/stories/2', { title: '' });
  assert.strictEqual((await run('DELETE', '/api/stories/3')).status, 200);
  assert.strictEqual((await run('DELETE', '/api/stories/3')).status, 404);

  // nós
  const node = (body) => run('POST', '/api/stories/2/nodes', body);
  const nodes = {};
  for (const type of ['event', 'character', 'location']) {
    const first = (await node({ type, name: 'Nome Ímpar' })).body.node;
    const second = (await node({ type, name: 'Nome Ímpar', metadata: { idade: 3 } })).body.node;
    nodes[type] = [first, second];
  }
  assert.deepStrictEqual(Object.values(nodes).flat().map((n) => n.key), [
    'event-nome-impar', 'event-nome-impar-2',
    'char-nome-impar', 'char-nome-impar-2',
    'loc-nome-impar', 'loc-nome-impar-2',
  ]);
  assert.strictEqual((await node({ type: 'event', name: 'a', key: 'chave' })).body.node.key, 'chave');
  assert.strictEqual((await node({ type: 'event', name: 'b', key: 'chave' })).body.node.key, 'chave-2');
  assert.strictEqual((await node({ type: 'event', name: 'c', key: 'Não Válida!' })).body.node.key, 'event-nao-valida');
  for (const [order, expected] of [[2.5, 2.5], ['7.75', 7.75], ['', 8.75], ['abc', 0], [null, 9.75]]) {
    r = await node({ type: 'event', name: `ordem ${order}`, chrono_order: order });
    assert.strictEqual(r.body.node.chrono_order, expected, `chrono_order ${order}`);
  }
  await node({ type: 'event', name: 'meta', metadata: '{quebrado', summary: ' s ', chrono_label: ' rótulo ' });
  assert.strictEqual((await node({ type: 'bicho', name: 'x' })).status, 400);
  assert.strictEqual((await node({ type: 'event', name: ' ' })).body.error, 'O nome/título é obrigatório.');

  const [a, b] = nodes.event;
  const [c] = nodes.character;
  r = await run('PUT', `/api/nodes/${a.id}`, { name: 'Renomeado', key: 'chave' });
  assert.strictEqual(r.body.node.key, 'chave-3');
  r = await run('PUT', `/api/nodes/${c.id}`, { type: 'location' });
  assert.deepStrictEqual([r.body.node.type, r.body.node.key], ['location', 'char-nome-impar']);
  await run('PUT', `/api/nodes/${b.id}`, { chrono_order: '', metadata: {}, key: '  ' });
  assert.strictEqual((await run('PUT', `/api/nodes/${b.id}`, { type: 'x' })).status, 400);
  assert.strictEqual((await run('PUT', '/api/nodes/99999', { name: 'x' })).status, 404);

  // arestas
  const edge = (source, target, relation, description) =>
    run('POST', '/api/stories/2/edges', { source_node_id: source, target_node_id: target, relation, description });
  const e1 = (await edge(a.id, b.id, ' conhece ', ' d ')).body.edge;
  const e2 = (await edge(String(b.id), c.id, 'vive_em')).body.edge;
  assert.deepStrictEqual([e1.relation, e1.description, e1.source_key, e1.target_key], [
    'conhece', 'd', 'chave-3', 'event-nome-impar-2',
  ]);
  assert.strictEqual((await edge(a.id, a.id, 'r')).body.error, 'Um elemento não pode ser conectado a ele mesmo.');
  assert.strictEqual((await edge(a.id, 1, 'r')).body.error, 'Os elementos selecionados não pertencem a esta história.');
  assert.strictEqual((await edge(a.id, b.id, '  ')).status, 400);
  assert.strictEqual((await edge(undefined, b.id, 'r')).status, 400);
  await run('PUT', `/api/edges/${e1.id}`, { relation: 'amigo' });
  await run('PUT', `/api/edges/${e1.id}`, { relation: '' });
  await run('DELETE', `/api/edges/${e2.id}`);
  assert.strictEqual((await run('DELETE', `/api/edges/${e2.id}`)).status, 404);
  await edge(a.id, c.id, 'cai_em_cascata');
  await run('DELETE', `/api/nodes/${a.id}`);
  r = await run('GET', '/api/stories/2');
  assert.strictEqual(r.body.edges.length, 0, 'excluir o nó remove as arestas dele');

  // reordenar
  const events = r.body.nodes.filter((n) => n.type === 'event').map((n) => n.id).reverse();
  r = await run('POST', '/api/stories/2/reorder-events', { orderedIds: [...events, c.id, 99999] });
  assert.deepStrictEqual(r.body.nodes.filter((n) => n.type === 'event').map((n) => n.id), events);
  await run('POST', '/api/stories/2/reorder-events', { orderedIds: 'x' });

  // exportar e importar
  const exported = await run('GET', '/api/stories/1/export');
  assert.strictEqual(exported.headers.get('content-disposition'), 'attachment; filename="o-farol-de-mare-baixa.graph.json"');
  r = await run('POST', '/api/stories/import-new', exported.body);
  assert.deepStrictEqual(
    [r.status, r.body.stats.nodesAdded, r.body.stats.edgesAdded, r.body.story.story.slug],
    [201, 10, 12, 'o-farol-de-mare-baixa-2']
  );
  const graph = {
    format: 'storybook-graph/v1',
    story: { title: 'Substituída', author: 'A' },
    nodes: [
      { key: 'a', type: 'character', name: 'A', metadata: { m: 1 } },
      { key: 'b', type: 'event', name: 'B', chrono_order: 2 },
      { key: 'a', type: 'location', name: 'Repetida' },
      { type: 'event', name: 'Sem chave' },
      { key: 'ruim', type: 'nada', name: 'x' },
    ],
    edges: [
      { source: 'a', target: 'b', relation: 'r1' },
      { source: 'a', target: 'b', relation: 'r1' },
      { source: 'a', target: 'a', relation: 'r' },
      { source: 'a', target: 'zzz', relation: 'r' },
      { source: 'a', target: 'b' },
    ],
  };
  r = await run('POST', '/api/stories/2/import', { mode: 'merge', graph });
  assert.deepStrictEqual(
    [r.body.stats.nodesAdded, r.body.stats.nodesUpdated, r.body.stats.edgesAdded, r.body.stats.edgesSkipped],
    [3, 1, 1, 4]
  );
  assert.strictEqual(r.body.story.story.title, 'Novo Título');
  r = await run('POST', '/api/stories/2/import', { mode: 'replace', graph });
  assert.deepStrictEqual(r.body.story.nodes.map((n) => n.name).sort(), ['Repetida', 'Sem chave', 'B'].sort());
  assert.strictEqual(r.body.story.story.title, 'Substituída');

  // sincronizar a partir do arquivo editado à mão
  const file = path.join(storiesDir(), 'acao-e-emocao-a-beira-do-ceu.graph.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.nodes.push({ key: 'do-arquivo', type: 'character', name: 'Do Arquivo' });
  doc.edges.push({ source: 'do-arquivo', target: 'b', relation: 'veio' });
  fs.writeFileSync(file, JSON.stringify(doc));
  r = await run('POST', '/api/stories/2/sync-from-file');
  assert.deepStrictEqual([r.body.stats.nodesAdded, r.body.stats.edgesAdded], [1, 1]);
  fs.writeFileSync(file, '{ quebrado');
  r = await run('POST', '/api/stories/2/sync-from-file');
  assert.match(r.body.error, /^Erro ao ler JSON do arquivo: /);
  // a mensagem do motor JavaScript varia entre versões do Node
  transcript.splice(-2, 1);
  fs.rmSync(file);
  r = await run('POST', '/api/stories/2/sync-from-file');
  assert.strictEqual(
    normalize(r.body.error),
    'Arquivo não encontrado: data/stories/acao-e-emocao-a-beira-do-ceu.graph.json'
  );
  await run('PUT', '/api/stories/2', {});

  // inexistentes e corpo inválido
  for (const [method, url] of [
    ['GET', '/api/stories/999'], ['GET', '/api/stories/999/export'], ['PUT', '/api/stories/999'],
    ['DELETE', '/api/stories/999'], ['POST', '/api/stories/999/nodes'], ['POST', '/api/stories/999/sync-from-file'],
    ['DELETE', '/api/nodes/999'], ['PUT', '/api/edges/999'], ['GET', '/api/nada'],
  ]) {
    r = await run(method, url, method === 'GET' ? undefined : { title: 'x', type: 'event', name: 'x' });
    assert.ok([400, 404].includes(r.status), `${method} ${url}: ${r.status}`);
  }
  r = await run('POST', '/api/stories', undefined, '{ruim');
  assert.deepStrictEqual([r.status, r.body.error], [400, 'JSON inválido no corpo da requisição.']);

  await run('GET', '/api/stories');
  for (const id of [1, 2, 4]) {
    await run('GET', `/api/stories/${id}`);
    await run('GET', `/api/stories/${id}/export`);
  }

  // a história mexida por último vem primeiro na biblioteca
  await new Promise((resolve) => setTimeout(resolve, 5));
  await call('PUT', '/api/stories/1', {});
  assert.strictEqual((await call('GET', '/api/stories')).body.stories[0].id, 1);

  return crypto.createHash('sha256').update(transcript.join('\n')).digest('hex');
}

// --- testes ---
test('histórias, nós, arestas e JSON iguais à versão sem login', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-regr-'));
  const app = await createApp({ dataDir: dir, env: { APP_SECRET: 'r'.repeat(40) } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;

  let cookie = '';
  async function call(method, url, body, raw) {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, headers: res.headers, body: await res.json() };
  }

  const password = /Senha provisória: (\S+)/.exec(fs.readFileSync(path.join(dir, 'admin-inicial.txt'), 'utf8'))[1];
  await call('POST', '/api/auth/login', { login: 'admin', password });
  const changed = await call('POST', '/api/auth/change-password', {
    currentPassword: password,
    newPassword: 'senha-nova-da-regressao',
  });
  assert.strictEqual(changed.status, 200);

  const storiesDir = () => path.join(dir, 'users', changed.body.user.id, 'stories');
  assert.strictEqual(await sequence(call, storiesDir), GOLDEN);
});
