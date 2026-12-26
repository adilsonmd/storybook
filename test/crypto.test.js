const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadMasterKey, hashPassword, verifyPassword } = require('../lib/crypto');
const { createRateLimiter } = require('../lib/rate-limit');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-crypto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('cifra campos com contexto e detecta adulteração', () => {
  const box = loadMasterKey({ dataDir: os.tmpdir(), env: { APP_SECRET: 'x'.repeat(32) } });
  const value = box.encryptField('fulana@exemplo.com', 'users.email:1');
  assert.match(value, /^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/);
  assert.notStrictEqual(value, box.encryptField('fulana@exemplo.com', 'users.email:1'));
  assert.strictEqual(box.decryptField(value, 'users.email:1'), 'fulana@exemplo.com');
  assert.throws(() => box.decryptField(value, 'users.email:2'));
  for (let i = 1; i <= 3; i++) {
    const parts = value.split('.');
    parts[i] = (parts[i][0] === 'A' ? 'B' : 'A') + parts[i].slice(1);
    assert.throws(() => box.decryptField(parts.join('.'), 'users.email:1'));
  }
  assert.strictEqual(box.blindIndex('a', 'c'), box.blindIndex('a', 'c'));
  assert.notStrictEqual(box.blindIndex('a', 'c'), box.blindIndex('a', 'd'));
});

test('chave mestra: produção exige APP_SECRET; fora dela usa secret.key', (t) => {
  const dir = tmp(t);
  assert.throws(() => loadMasterKey({ dataDir: dir, env: { NODE_ENV: 'production' } }), /APP_SECRET/);
  assert.throws(() => loadMasterKey({ dataDir: dir, env: { APP_SECRET: 'curta' } }), /32/);
  const a = loadMasterKey({ dataDir: dir, env: {} });
  const b = loadMasterKey({ dataDir: dir, env: {} });
  assert.strictEqual(b.decryptField(a.encryptField('oi', 'c'), 'c'), 'oi');
  fs.rmSync(path.join(dir, 'secret.key'));
  fs.writeFileSync(path.join(dir, 'accounts.db'), '');
  assert.throws(() => loadMasterKey({ dataDir: dir, env: {} }), /falta a chave/);
});

test('senhas em Argon2id no formato PHC', async () => {
  const hashes = await Promise.all(['senha-numero-1', 'senha-numero-1', 'outra-senha-22'].map(hashPassword));
  assert.match(hashes[0], /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
  assert.notStrictEqual(hashes[0], hashes[1]);
  assert.strictEqual(await verifyPassword('senha-numero-1', hashes[0]), true);
  assert.strictEqual(await verifyPassword('senha-errada-00', hashes[0]), false);
  assert.strictEqual(await verifyPassword('x', 'lixo'), false);
});

test('limite de tentativas expira e tem tamanho máximo', () => {
  let time = 0;
  const limiter = createRateLimiter({ limit: 2, windowMs: 10000, maxKeys: 3, now: () => time });
  assert.deepStrictEqual([limiter.take('a'), limiter.take('a'), limiter.take('a')], [0, 0, 10]);
  for (let i = 0; i < 20; i++) limiter.take(`k${i}`);
  assert.ok(limiter.size <= 3);
  assert.strictEqual(limiter.take('a'), 10, 'chave bloqueada não é descartada antes das livres');
  time = 10000;
  assert.strictEqual(limiter.take('a'), 0);
});
