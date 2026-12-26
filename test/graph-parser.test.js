const test = require('node:test');
const assert = require('node:assert');
const { parseGraph, GraphParseError } = require('../lib/graph-parser');

const paths = (r) => r.warnings.map((w) => w.path);

test('aceita texto e objeto, com BOM', () => {
  const doc = { format: 'storybook-graph/v1', nodes: [{ type: 'event', name: 'A', extra: 1 }] };
  const a = parseGraph(doc);
  const b = parseGraph('\uFEFF' + JSON.stringify(doc));
  assert.deepStrictEqual(a.nodes, [{ type: 'event', name: 'A' }]);
  assert.deepStrictEqual(b.nodes, a.nodes);
  assert.strictEqual(a.story, null);
  assert.deepStrictEqual(a.edges, []);
});

test('erros de sintaxe informam linha e coluna', () => {
  const cases = [
    ['{\n  "a": 1,\n  oops\n}', 3, 3],
    ['{"a": [1, 2,]}', 1, 13],
    ['{\n"a": "sem fim', 2, 6],
    ['', 1, 1],
    ['{} x', 1, 4],
  ];
  for (const [text, line, column] of cases) {
    assert.throws(
      () => parseGraph(text),
      (e) => e instanceof GraphParseError && e.message.includes(`linha ${line}, coluna ${column}.`),
      text
    );
  }
});

test('erros estruturais', () => {
  const bad = [
    [], 1, null, 'null', '[]',
    { format: 'outro' },
    { story: 'x' },
    { story: [] },
    { nodes: {} },
    { edges: 'x' },
    { nodes: new Array(20001).fill({}) },
    { edges: new Array(50001).fill({}) },
  ];
  for (const input of bad) assert.throws(() => parseGraph(input), GraphParseError);
});

test('itens com problema são ignorados com aviso', () => {
  const r = parseGraph({
    nodes: [
      null,
      { type: 'event' },
      { type: 'event', name: '   ' },
      { type: 'objeto', name: 'X' },
      { key: 'a', type: 'event', name: 'A' },
      { key: 'a', type: 'event', name: 'A2' },
    ],
    edges: [
      null,
      { source: 'a', target: 'b' },
      { source: 'a', target: 'b', relation: '  ' },
      { target: 'b', relation: 'r' },
      { source: 'a', target: 'a', relation: 'r' },
      { source: ' a ', target: 'no-banco', relation: ' r ' },
    ],
  });
  assert.strictEqual(r.nodes.length, 2);
  assert.deepStrictEqual(r.edges, [{ source: 'a', target: 'no-banco', relation: 'r', description: '' }]);
  assert.strictEqual(r.edges[0].path, 'edges[5]');
  assert.deepStrictEqual(paths(r), [
    'nodes[0]', 'nodes[1]', 'nodes[2]', 'nodes[3]', 'nodes[5]',
    'edges[0]', 'edges[1]', 'edges[2]', 'edges[3]', 'edges[4]',
  ]);
});
