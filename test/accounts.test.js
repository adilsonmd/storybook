const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadMasterKey } = require('../lib/crypto');
const { openAccounts } = require('../lib/accounts');

const SECRET = 's'.repeat(40);

function setup(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-acc-'));
  const env = { APP_SECRET: SECRET, ...extra };
  const clock = { time: Date.now() };
  const accounts = openAccounts({
    dataDir: dir,
    crypto: loadMasterKey({ dataDir: dir, env }),
    now: () => clock.time,
    env,
  });
  t.after(() => {
    accounts.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, accounts, clock };
}

test('ensureAdmin cria uma única vez e grava a senha só no arquivo', async (t) => {
  const { dir, accounts } = setup(t);
  const first = await accounts.ensureAdmin();
  assert.strictEqual(first.created, true);
  assert.ok(fs.readFileSync(path.join(dir, 'admin-inicial.txt'), 'utf8').includes('Senha provisória'));
  const second = await accounts.ensureAdmin();
  assert.deepStrictEqual([second.created, second.adminId], [false, first.adminId]);
});

test('ensureAdmin com ADMIN_PASSWORD não grava arquivo', async (t) => {
  const { dir, accounts } = setup(t, { ADMIN_PASSWORD: 'senha-do-ambiente', ADMIN_USERNAME: 'chefia' });
  await accounts.ensureAdmin();
  assert.strictEqual(fs.existsSync(path.join(dir, 'admin-inicial.txt')), false);
  const user = await accounts.verifyLogin('CHEFIA', 'senha-do-ambiente');
  assert.strictEqual(user.must_change_password, true);
});

test('cadastro duplicado, concorrente inclusive, dá 409', async (t) => {
  const { accounts } = setup(t);
  const data = { username: 'Maria', email: 'maria@exemplo.com', password: 'senha-bem-longa' };
  // A ordem em que os hashes terminam varia: os concorrentes repetem os dois campos
  const results = await Promise.allSettled([
    accounts.register(data),
    accounts.register({ ...data, username: 'maria', email: 'MARIA@exemplo.com' }),
  ]);
  assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.strictEqual(results.find((r) => r.status === 'rejected').reason.code, 'in_use');
  for (const repeated of [{ username: 'maria', email: 'outra@exemplo.com' }, { username: 'outra', email: 'MARIA@exemplo.com' }]) {
    await assert.rejects(accounts.register({ ...data, ...repeated }), { code: 'in_use' });
  }
});

test('sessão expira em 7 dias', async (t) => {
  const { accounts, clock } = setup(t);
  const { adminId } = await accounts.ensureAdmin();
  const { token } = accounts.createSession(adminId);
  clock.time += 7 * 86400000 - 1000;
  assert.ok(accounts.getSessionUser(token));
  clock.time += 2000;
  assert.strictEqual(accounts.getSessionUser(token), null);
});

test('chave diferente impede abrir a base', (t) => {
  const { dir } = setup(t);
  const env = { APP_SECRET: 'o'.repeat(40) };
  assert.throws(() => openAccounts({ dataDir: dir, crypto: loadMasterKey({ dataDir: dir, env }), env }), /não é a mesma/);
});

test('script redefine a senha e encerra as sessões', async (t) => {
  const { dir, accounts } = setup(t);
  const { adminId } = await accounts.ensureAdmin();
  const { token } = accounts.createSession(adminId);
  const script = path.join(__dirname, '..', 'scripts', 'redefinir-senha.js');
  const out = execFileSync(process.execPath, [script, 'admin'], {
    env: { ...process.env, DATA_DIR: dir, APP_SECRET: SECRET },
    encoding: 'utf8',
  });
  const password = /Senha provisória: (\S+)/.exec(out)[1];
  assert.strictEqual(accounts.getSessionUser(token), null);
  assert.strictEqual((await accounts.verifyLogin('admin', password)).must_change_password, true);
  assert.strictEqual(fs.existsSync(path.join(dir, 'admin-inicial.txt')), false);
});
