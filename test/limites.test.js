const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('../lib/store');
const { openAccounts } = require('../lib/accounts');
const { loadMasterKey } = require('../lib/crypto');
const { parseGraph, GraphParseError } = require('../lib/graph-parser');
const { ipKey, readJsonBody } = require('../lib/http');
const { createApp } = require('../server');

// Pasta temporária; o que for registrado em `closers` fecha antes de apagá-la
function tempDir(t, closers = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-lim-'));
  t.after(async () => {
    for (const close of closers) await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function newStore(t) {
  const closers = [];
  const dir = tempDir(t, closers);
  const store = openStore({ dir });
  closers.push(store.close);
  return { dir, store };
}

// ---------------------------------------------------------------------------
// Importação: igual ao modelo ingênuo (um sufixo de cada vez, busca linear)
// ---------------------------------------------------------------------------
const PREFIX = { event: 'event', character: 'char', location: 'loc' };
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'item';

function naiveImport(model, graph) {
  const stats = { nodesAdded: 0, nodesUpdated: 0, edgesAdded: 0, edgesSkipped: 0 };
  const uniqueKey = (type, desired, self) => {
    const base = /^[a-z0-9][a-z0-9_-]*$/.test(desired) ? desired : `${PREFIX[type]}-${slug(desired)}`;
    let candidate = base;
    for (let n = 2; model.nodes.some((x) => x !== self && x.key === candidate); n++) candidate = `${base}-${n}`;
    return candidate;
  };
  const nextOrder = () => {
    const orders = model.nodes.filter((x) => x.type === 'event').map((x) => x.chrono_order);
    return orders.length ? Math.max(...orders) + 1 : 1;
  };
  const byKey = new Map(model.nodes.map((x) => [x.key, x]));

  for (const raw of graph.nodes) {
    const desired = raw.key?.trim();
    const found = desired ? byKey.get(desired) : null;
    if (found) {
      found.key = uniqueKey(raw.type, raw.key.trim(), found);
      found.type = raw.type;
      found.name = raw.name;
      found.chrono_order = raw.chrono_order ?? found.chrono_order;
      stats.nodesUpdated++;
    } else {
      const node = {
        key: uniqueKey(raw.type, raw.key || `${PREFIX[raw.type]}-${slug(raw.name)}`),
        type: raw.type,
        name: raw.name,
        chrono_order: raw.type === 'event' ? raw.chrono_order ?? nextOrder() : 0,
      };
      model.nodes.push(node);
      byKey.set(node.key, node);
      stats.nodesAdded++;
    }
  }

  for (const e of graph.edges) {
    const source = byKey.get(e.source);
    const target = byKey.get(e.target);
    const repeated = model.edges.some((x) => x.source === source && x.target === target && x.relation === e.relation);
    if (!source || !target || source === target || repeated) stats.edgesSkipped++;
    else {
      model.edges.push({ source, target, relation: e.relation });
      stats.edgesAdded++;
    }
  }
  return stats;
}

test('importação aleatória dá o mesmo resultado do modelo ingênuo', (t) => {
  let seed = 12345;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (list) => list[random(list.length)];

  const names = ['a', 'A', 'a b', 'a 2', 'a 3', 'b'];
  const keys = [undefined, undefined, undefined, 'event-a', 'event-a-2', 'event-a-4', 'char-a-3', 'loc-b', 'x', 'x-2', 'Chave Ruim'];
  const refs = ['event-a', 'event-a-2', 'event-a-3', 'event-a-4', 'char-a', 'x', 'x-2', 'velha chave', 'nada'];
  const randomGraph = () => ({
    nodes: Array.from({ length: random(30) }, () => ({
      key: random(8) ? pick(keys) : 'velha chave',
      type: pick(['event', 'event', 'character', 'location']),
      name: pick(names),
      ...(random(5) ? {} : { chrono_order: random(20) }),
    })),
    edges: Array.from({ length: random(30) }, () => ({ source: pick(refs), target: pick(refs), relation: pick(['r', 's', '1 r']) })),
  });

  for (let round = 0; round < 60; round++) {
    const { dir, store } = newStore(t);
    const id = store.createStory({ title: 'x' }).story.id;
    const model = { nodes: [], edges: [] };

    // key antiga fora do padrão: a atualização a renomeia no meio da importação
    if (round % 3 === 0) {
      const db = new DatabaseSync(path.join(dir, 'storybook.db'));
      db.prepare("INSERT INTO nodes (story_id, key, type, name, chrono_order, created_at, updated_at) VALUES (?, 'velha chave', 'event', 'v', 1, '', '')").run(id);
      db.close();
      model.nodes.push({ key: 'velha chave', type: 'event', name: 'v', chrono_order: 1 });
    }

    for (let step = 0; step < 3; step++) {
      const graph = randomGraph();
      const expected = naiveImport(model, graph);
      const { stats, story } = store.importGraphIntoStory(id, graph, 'merge');
      delete stats.warnings;
      assert.deepStrictEqual(stats, expected, `rodada ${round}.${step}`);
      const byId = new Map(story.nodes.map((n) => [n.id, n.key]));
      const flat = (n) => `${n.key}|${n.type}|${n.name}|${n.chrono_order}`;
      assert.deepStrictEqual(story.nodes.map(flat).sort(), model.nodes.map(flat).sort(), `rodada ${round}.${step}`);
      assert.deepStrictEqual(
        story.edges.map((e) => `${byId.get(e.source_node_id)}|${byId.get(e.target_node_id)}|${e.relation}`),
        model.edges.map((e) => `${e.source.key}|${e.target.key}|${e.relation}`),
        `rodada ${round}.${step}`
      );
    }
  }
});

test('importação no limite com nomes idênticos é linear', (t) => {
  const { store } = newStore(t);
  const nodes = Array.from({ length: 5000 }, () => ({ type: 'event', name: 'Igual' }));
  const edges = Array.from({ length: 10000 }, (_, i) => ({
    source: 'event-igual',
    target: `event-igual-${2 + (i % 4999)}`,
    relation: `r${i % 3}`,
  }));
  const start = performance.now();
  const { stats } = store.createStoryFromGraphJson({ story: { title: 'x' }, nodes, edges });
  // folga larga para máquinas lentas; a versão quadrática levava minutos
  assert.ok(performance.now() - start < 20000);
  assert.deepStrictEqual([stats.nodesAdded, stats.edgesAdded], [5000, 10000]);
});

test('limites do parser e no máximo 200 avisos mais o resumo', (t) => {
  assert.throws(() => parseGraph({ nodes: new Array(5001).fill({}) }), GraphParseError);
  assert.throws(() => parseGraph({ edges: new Array(10001).fill({}) }), GraphParseError);
  const { store } = newStore(t);
  const id = store.createStory({ title: 'x' }).story.id;
  const { stats } = store.importGraphIntoStory(id, { nodes: new Array(450).fill({}) });
  assert.strictEqual(stats.warnings.length, 201);
  assert.strictEqual(stats.warnings[200].message, 'Mais 250 avisos omitidos.');
});

test('objeto no lugar de texto ou número é erro do cliente', (t) => {
  const { store } = newStore(t);
  const id = store.createStory({ title: 'x' }).story.id;
  const bad = { toString: 1, valueOf: 1 };
  const node = store.createNode(id, { type: 'event', name: 'n' });
  for (const attempt of [
    () => store.createStory({ title: bad }),
    () => store.updateStory(id, { genre: bad }),
    () => store.createNode(id, { type: 'event', name: bad }),
    () => store.createNode(id, { type: 'event', name: 'a', chrono_order: bad }),
    () => store.updateNode(node.id, { key: bad }),
    () => store.createEdge(id, { source_node_id: bad, target_node_id: 1, relation: 'r' }),
    () => store.reorderEvents(id, [bad]),
    () => store.importGraphIntoStory(id, { nodes: [{ type: 'event', name: bad }] }),
    () => store.importGraphIntoStory(id, { edges: [{ source: 'a', target: 'b', relation: bad }] }),
    () => store.createStoryFromGraphJson({ story: { title: 't', slug: bad } }),
  ]) {
    assert.throws(attempt, (e) => e instanceof GraphParseError && /Valor inválido/.test(e.message));
  }
});

test('chaves de limite: IPv6 por /64 e IPv4 mapeado vira IPv4', () => {
  assert.strictEqual(ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.strictEqual(ipKey('2001:0DB8:0001:0002::1'), '2001:db8:1:2::/64');
  assert.strictEqual(ipKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.strictEqual(ipKey('::1'), '0:0:0:0::/64');
  assert.strictEqual(ipKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.strictEqual(ipKey('::ffff:192.168.0.10'), '192.168.0.10');
  assert.strictEqual(ipKey('::ffff:c0a8:000a'), '192.168.0.10');
  assert.strictEqual(ipKey('10.0.0.1'), '10.0.0.1');
});

test('teto de cadastros pendentes, inclusive simultâneos', async (t) => {
  const closers = [];
  const dir = tempDir(t, closers);
  const env = { APP_SECRET: 's'.repeat(40) };
  const accounts = openAccounts({ dataDir: dir, crypto: loadMasterKey({ dataDir: dir, env }), env, maxPending: 2 });
  closers.push(accounts.close);
  const results = await Promise.allSettled(
    [1, 2, 3, 4].map((n) => accounts.register({ username: `u${n}a`, email: `u${n}@x.com`, password: 'senha-bem-longa' }))
  );
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.strictEqual(rejected.length, 2);
  for (const r of rejected) assert.deepStrictEqual([r.reason.status, r.reason.code], [503, 'pending_full']);
});

async function start(t, extra = {}) {
  const closers = [];
  const dir = tempDir(t, closers);
  const app = await createApp({ dataDir: dir, env: { APP_SECRET: 'k'.repeat(40), ...extra } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  closers.push(app.close);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (url, body, headers = {}) =>
    fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const password = /Senha provisória: (\S+)/.exec(fs.readFileSync(path.join(dir, 'admin-inicial.txt'), 'utf8'))[1];
  const login = (secret, ip, name = 'admin') =>
    post('/api/auth/login', { login: name, password: secret }, ip ? { 'x-forwarded-for': ip } : {});
  return { app, base, post, login, password };
}

test('teto geral da conta não tranca um IP sem falhas', async (t) => {
  const { login, password } = await start(t, { TRUST_PROXY: '1' });
  const flood = await Promise.all(
    Array.from({ length: 100 }, (_, i) => login('errada-errada', `10.0.${Math.floor(i / 10)}.1`))
  );
  assert.ok(flood.every((r) => r.status === 401));
  // IP já com falhas além das reservadas continua barrado
  assert.strictEqual((await login(password, '10.0.0.1')).status, 429);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await login('errada-errada', '2001:db8::1')).status);
  assert.deepStrictEqual(statuses, [401, 401, 401, 429]);
  // mesmo /64, mesma origem
  assert.strictEqual((await login(password, '2001:db8::2')).status, 429);
  assert.strictEqual((await login(password, '172.16.0.1')).status, 200);
});

test('com Secure: cookie __Host- e HSTS; sem Secure, nenhum dos dois', async (t) => {
  const secure = await start(t, { COOKIE_SECURE: '1' });
  const res = await secure.login(secure.password);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^__Host-sb_session=/);
  assert.strictEqual(res.headers.get('strict-transport-security'), 'max-age=31536000');
  const me = (value) => fetch(`${secure.base}/api/auth/me`, { headers: { cookie: value } });
  assert.strictEqual((await me(cookie)).status, 200);
  assert.strictEqual((await me(cookie.replace('__Host-', ''))).status, 401);

  const plain = await start(t);
  const other = await plain.login(plain.password);
  assert.match(other.headers.get('set-cookie'), /^sb_session=/);
  assert.strictEqual(other.headers.get('strict-transport-security'), null);
});

test('corpo abortado não vira erro no log', async (t) => {
  const { app } = await start(t);
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));

  const closed = new Promise((resolve) =>
    app.server.once('request', (req) => req.once('close', () => setImmediate(resolve)))
  );
  const req = http.request({
    port: app.server.address().port,
    host: '127.0.0.1',
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'content-type': 'application/json', 'content-length': 100 },
  });
  req.on('error', () => {});
  req.write('{"login":', () => setTimeout(() => req.destroy(), 20));
  await closed;
  assert.deepStrictEqual(logged, []);
});

test('corpo JSON aceita até 4 MB', async () => {
  const send = (size) => {
    const req = Object.assign(new PassThrough(), { destroy() {} });
    const body = readJsonBody(req);
    req.end(JSON.stringify('a'.repeat(size - 2)));
    return body;
  };
  assert.strictEqual((await send(4 * 1024 * 1024)).length, 4 * 1024 * 1024 - 2);
  await assert.rejects(send(4 * 1024 * 1024 + 1), /excede 4 MB/);
});

test('história acima do limite é recusada sem deixar rastro', (t) => {
  const { dir, store } = newStore(t);
  const id = store.createStory({ title: 'Grande' }).story.id;
  const big = 'x'.repeat(1_400_000);
  store.createNode(id, { type: 'event', name: 'a', details: big });
  const b = store.createNode(id, { type: 'event', name: 'b', details: big });
  const before = fs.readFileSync(path.join(dir, 'stories', 'grande.graph.json'), 'utf8');

  const limit = /limite de 3 milhões/;
  const metadata = { itens: Array(150_000).fill({}) };
  assert.throws(() => store.createNode(id, { type: 'event', name: 'c', metadata }), limit);
  assert.throws(() => store.updateNode(b.id, { details: big + big }), limit);
  assert.throws(() => store.importGraphIntoStory(id, { nodes: [{ type: 'event', name: 'd', details: big }] }), limit);
  assert.throws(() => store.updateStory(id, { synopsis: 'x'.repeat(100_001) }), /100 mil/);

  assert.strictEqual(store.getStoryFull(id).nodes.length, 2);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'stories', 'grande.graph.json'), 'utf8'), before);
  store.deleteNode(b.id);
  store.createNode(id, { type: 'event', name: 'c' });
});
