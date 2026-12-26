const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('../lib/store');
const { createUserBases } = require('../lib/user-bases');

function setup(t, options = {}) {
  // apóstrofo no caminho exercita o VACUUM INTO
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bases-o'x-"));
  const bases = createUserBases({ dataDir, ...options });
  const cleanup = [];
  t.after(() => {
    bases.closeAll();
    cleanup.forEach((fn) => fn());
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, bases, cleanup };
}

test('isolamento entre dois usuários', (t) => {
  const { dataDir, bases } = setup(t);
  const [a, b] = [randomUUID(), randomUUID()];
  bases.forUser(a).createStory({ title: 'Só da A' });
  assert.strictEqual(bases.forUser(a).listStories().length, 2);
  const listB = bases.forUser(b).listStories();
  assert.strictEqual(listB.length, 1);
  assert.strictEqual(listB[0].json_file, `data/users/${b}/stories/o-farol-de-mare-baixa.graph.json`);
  assert.ok(fs.existsSync(path.join(dataDir, 'users', a, 'stories', 'so-da-a.graph.json')));
  assert.ok(!fs.existsSync(path.join(dataDir, 'users', b, 'stories', 'so-da-a.graph.json')));
  assert.strictEqual(bases.forUser(a.toUpperCase()), bases.forUser(a));
});

test('userId inválido é recusado', (t) => {
  const { dataDir, bases } = setup(t);
  const bad = ['..', '../x', '..\\x', '', 'admin', `${randomUUID()}/..`, `../${randomUUID()}`, 1, null, undefined];
  for (const id of bad) {
    assert.throws(() => bases.forUser(id), /inválido/);
    assert.throws(() => bases.adoptLegacy(id), /inválido/);
  }
  assert.deepStrictEqual(fs.readdirSync(dataDir), []);
});

test('LRU fecha a menos usada e reabre sem novo seed', (t) => {
  const { bases } = setup(t, { maxOpen: 2 });
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const first = bases.forUser(a);
  first.deleteStory(first.listStories()[0].id);
  const second = bases.forUser(b);
  bases.forUser(a); // a passa a ser a mais recente
  bases.forUser(c); // fecha b
  assert.throws(() => second.listStories());
  assert.strictEqual(bases.forUser(a), first);
  bases.forUser(b);
  bases.forUser(c); // fecha a
  assert.throws(() => first.listStories());
  assert.deepStrictEqual(bases.forUser(a).listStories(), []);
});

test('adoptLegacy copia base em WAL sem alterar a original', (t) => {
  const { dataDir, bases, cleanup } = setup(t);
  const id = randomUUID();
  assert.strictEqual(bases.adoptLegacy(id), false);

  // simula a base antiga com dados ainda só no WAL (sem checkpoint)
  const source = path.join(dataDir, 'origem');
  const old = openStore({ dir: source, seedIfNew: true });
  cleanup.unshift(() => old.close());
  old.createStory({ title: 'Somente no WAL' });
  const legacy = path.join(dataDir, 'storybook.db');
  for (const suffix of ['', '-wal']) {
    fs.copyFileSync(path.join(source, 'storybook.db') + suffix, legacy + suffix);
  }
  old.close();
  assert.ok(fs.statSync(`${legacy}-wal`).size > 0);
  const snapshot = () => [fs.readFileSync(legacy), fs.readFileSync(`${legacy}-wal`)];
  const before = snapshot();

  // sobra de uma tentativa anterior
  const userDir = path.join(dataDir, 'users', id);
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(path.join(userDir, 'storybook.db.adopt.tmp'), 'lixo');

  assert.strictEqual(bases.adoptLegacy(id), true);
  assert.deepStrictEqual(snapshot(), before);
  assert.ok(!fs.existsSync(path.join(userDir, 'storybook.db.adopt.tmp')));
  assert.deepStrictEqual(
    bases.forUser(id).listStories().map((s) => s.slug).sort(),
    ['o-farol-de-mare-baixa', 'somente-no-wal']
  );
  assert.ok(fs.existsSync(path.join(userDir, 'stories', 'somente-no-wal.graph.json')));
  assert.strictEqual(bases.adoptLegacy(id), false);

  const check = new DatabaseSync(legacy, { readOnly: true });
  assert.strictEqual(check.prepare('SELECT COUNT(*) AS n FROM stories').get().n, 2);
  check.close();
});

test('adoptLegacy não sobrescreve base existente', (t) => {
  const { dataDir, bases } = setup(t);
  openStore({ dir: dataDir }).close();
  const id = randomUUID();
  bases.forUser(id);
  assert.strictEqual(bases.adoptLegacy(id), false);
  assert.strictEqual(bases.forUser(id).listStories().length, 1);
});
