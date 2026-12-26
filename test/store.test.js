const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../lib/store');

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-store-'));
  const stores = [];
  const reopen = () => {
    const s = openStore({ dir, fileLabel: 'rotulo/stories', ...options });
    stores.push(s);
    return s;
  };
  t.after(() => {
    stores.forEach((s) => s.close());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, reopen, store: reopen() };
}

const readMirror = (store, slug) =>
  JSON.parse(fs.readFileSync(path.join(store.STORIES_JSON_DIR, `${slug}.graph.json`), 'utf8'));

test('seed só em base nova; não volta depois de apagar tudo', (t) => {
  const { store, reopen } = setup(t, { seedIfNew: true });
  const [story] = store.listStories();
  assert.strictEqual(story.slug, 'o-farol-de-mare-baixa');
  assert.deepStrictEqual(story.counts, { events: 4, characters: 3, locations: 3, edges: 12 });
  assert.strictEqual(story.json_file, 'rotulo/stories/o-farol-de-mare-baixa.graph.json');
  assert.strictEqual(readMirror(store, story.slug).edges.length, 12);
  store.deleteStory(story.id);
  store.close();
  assert.deepStrictEqual(reopen().listStories(), []);
});

test('sem seedIfNew a base nasce vazia', (t) => {
  assert.deepStrictEqual(setup(t).store.listStories(), []);
});

test('CRUD, chaves geradas e espelho JSON', (t) => {
  const { store } = setup(t);
  const { story } = store.createStory({ title: ' Ação! ' });
  assert.strictEqual(story.slug, 'acao');
  assert.strictEqual(store.createStory({ title: 'Ação' }).story.slug, 'acao-2');

  const a = store.createNode(story.id, { type: 'character', name: 'Zé' });
  const b = store.createNode(story.id, { type: 'character', name: 'Zé' });
  const l = store.createNode(story.id, { type: 'location', name: 'Cais' });
  const e = store.createNode(story.id, { type: 'event', name: 'Fim', metadata: { x: 1 } });
  assert.deepStrictEqual([a.key, b.key, l.key, e.key], ['char-ze', 'char-ze-2', 'loc-cais', 'event-fim']);
  assert.strictEqual(e.chrono_order, 1);
  assert.throws(() => store.createNode(story.id, { type: 'event', name: ' ' }), /O nome\/título é obrigatório/);

  const edge = store.createEdge(story.id, { source_node_id: a.id, target_node_id: e.id, relation: 'viu' });
  assert.strictEqual(edge.source_key, 'char-ze');
  assert.throws(
    () => store.createEdge(story.id, { source_node_id: a.id, target_node_id: a.id, relation: 'x' }),
    /ele mesmo/
  );
  assert.strictEqual(store.updateEdge(edge.id, { description: 'd' }).description, 'd');
  assert.strictEqual(store.updateNode(a.id, { summary: 's' }).name, 'Zé');
  store.reorderEvents(story.id, [e.id]);

  const doc = readMirror(store, 'acao');
  assert.strictEqual(doc.nodes.length, 4);
  assert.deepStrictEqual(doc.nodes.find((n) => n.key === 'event-fim').metadata, { x: 1 });

  store.deleteNode(a.id);
  assert.strictEqual(store.getStoryFull(story.id).edges.length, 0);
});

test('importação: atualiza por chave, mantém ausentes, conta ignoradas', (t) => {
  const { store } = setup(t);
  const { story } = store.createStory({ title: 'T' });
  const a = store.createNode(story.id, { type: 'event', name: 'A', summary: 'fica', metadata: { m: 1 } });

  const { stats, story: full } = store.importGraphIntoStory(story.id, {
    nodes: [
      { key: a.key, type: 'event', name: 'A novo' },
      { key: 'loc-b', type: 'location', name: 'B' },
      { key: 'loc-b', type: 'location', name: 'B2' },
      { type: 'event' },
    ],
    edges: [
      { source: a.key, target: 'loc-b', relation: 'em' },
      { source: a.key, target: 'loc-b', relation: 'em' },
      { source: a.key, target: 'nada', relation: 'em' },
      { source: a.key, target: a.key, relation: 'em' },
      { source: a.key, target: 'loc-b' },
    ],
  });

  const { warnings, ...counts } = stats;
  assert.deepStrictEqual(counts, { nodesAdded: 1, nodesUpdated: 2, edgesAdded: 1, edgesSkipped: 4 });
  assert.deepStrictEqual(warnings.map((w) => w.path).sort(), ['edges[2]', 'edges[3]', 'edges[4]', 'nodes[2]', 'nodes[3]']);
  const updated = full.nodes.find((n) => n.key === a.key);
  assert.deepStrictEqual([updated.name, updated.summary, updated.metadata], ['A novo', 'fica', { m: 1 }]);
  assert.strictEqual(full.nodes.find((n) => n.key === 'loc-b').name, 'B2');

  // ponta que só existe no banco
  const again = store.importGraphIntoStory(story.id, {
    nodes: [{ key: 'char-c', type: 'character', name: 'C' }],
    edges: [{ source: 'char-c', target: a.key, relation: 'viu' }],
  });
  assert.strictEqual(again.stats.edgesAdded, 1);
});

test('replace sem lista de nós não apaga nada', (t) => {
  const { store } = setup(t, { seedIfNew: true });
  const [{ id }] = store.listStories();
  for (const payload of [{}, { edges: [] }, { nodes: null }, { nodes: 'x' }, { story: { title: 'Z' } }]) {
    assert.throws(() => store.importGraphIntoStory(id, payload, 'replace'));
  }
  const full = store.getStoryFull(id);
  assert.deepStrictEqual([full.nodes.length, full.edges.length], [10, 12]);
  assert.strictEqual(full.story.title, 'O Farol de Maré Baixa');

  const replaced = store.importGraphIntoStory(id, { story: { title: 'Nova' }, nodes: [] }, 'replace');
  assert.strictEqual(replaced.story.story.title, 'Nova');
  assert.strictEqual(replaced.story.nodes.length, 0);
});

test('criação e importação são tudo ou nada', (t) => {
  const { store } = setup(t);
  // valor que faz String() falhar no meio da gravação
  const broken = { toString: 1, valueOf: 1 };
  const nodes = [
    { key: 'char-a', type: 'character', name: 'A' },
    { key: 'char-b', type: 'character', name: 'B', summary: broken },
  ];

  assert.throws(() => store.createStoryFromGraphJson({ story: { title: 'X' }, nodes }));
  assert.throws(() => store.createStoryFromGraphJson({ story: { title: 'X' }, nodes: {} }));
  assert.throws(() => store.createStoryFromGraphJson({ story: {} }), /pelo menos "title"/);
  assert.deepStrictEqual(store.listStories(), []);
  assert.deepStrictEqual(fs.readdirSync(store.STORIES_JSON_DIR), []);

  const { story } = store.createStory({ title: 'Y' });
  store.createNode(story.id, { type: 'location', name: 'Fica' });
  for (const mode of ['merge', 'replace']) {
    assert.throws(() => store.importGraphIntoStory(story.id, { nodes }, mode));
    assert.deepStrictEqual(store.getStoryFull(story.id).nodes.map((n) => n.name), ['Fica']);
  }

  const ok = store.createStoryFromGraphJson({ story: { title: 'Z' }, nodes: nodes.slice(0, 1) });
  assert.strictEqual(ok.stats.nodesAdded, 1);
  assert.strictEqual(readMirror(store, 'z').nodes.length, 1);
});

test('sincroniza pelo arquivo em disco', (t) => {
  const { store } = setup(t);
  const { story } = store.createStory({ title: 'S' });
  const file = path.join(store.STORIES_JSON_DIR, 's.graph.json');
  const doc = readMirror(store, 's');
  doc.nodes.push({ key: 'char-n', type: 'character', name: 'N' });
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.strictEqual(store.syncStoryFromFile(story.id).stats.nodesAdded, 1);

  fs.writeFileSync(file, '{');
  assert.throws(() => store.syncStoryFromFile(story.id), /Erro ao ler JSON do arquivo/);
  fs.rmSync(file);
  assert.throws(() => store.syncStoryFromFile(story.id), /Arquivo não encontrado: rotulo\/stories\/s\.graph\.json/);
});
