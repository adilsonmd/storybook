const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

async function start(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-srv-'));
  const app = await createApp({ dataDir: dir, env: { APP_SECRET: 'k'.repeat(40), ...extra } });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { port } = app.server.address();

  // http.request preserva o caminho cru (fetch normalizaria "..")
  function call(method, url, { body, cookie, headers = {}, raw } = {}) {
    const data = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const all = { ...headers };
    if (method !== 'GET' && method !== 'HEAD') all['content-type'] ??= 'application/json';
    if (cookie) all.cookie = cookie;
    if (data !== undefined) all['content-length'] = Buffer.byteLength(data);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: all }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {}
          const set = res.headers['set-cookie']?.[0];
          resolve({ status: res.statusCode, headers: res.headers, text, body: json, set, cookie: set?.split(';')[0] });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  }

  const adminPassword = () =>
    /Senha provisória: (\S+)/.exec(fs.readFileSync(path.join(dir, 'admin-inicial.txt'), 'utf8'))[1];
  const login = (name, password) => call('POST', '/api/auth/login', { body: { login: name, password } });

  async function readyAdmin() {
    const first = await login('admin', adminPassword());
    const changed = await call('POST', '/api/auth/change-password', {
      cookie: first.cookie,
      body: { currentPassword: adminPassword(), newPassword: 'nova-senha-do-admin' },
    });
    return changed.cookie;
  }

  async function approvedUser(admin, username) {
    const password = `senha-de-${username}`;
    await call('POST', '/api/auth/register', { body: { username, email: `${username}@exemplo.com`, password } });
    const { body } = await call('GET', '/api/admin/users', { cookie: admin });
    const { id } = body.users.find((u) => u.username === username);
    await call('POST', `/api/admin/users/${id}/approve`, { cookie: admin });
    return { id, password, cookie: (await login(username, password)).cookie };
  }

  return { dir, call, login, adminPassword, readyAdmin, approvedUser };
}

test('ciclo completo: cadastro, aprovação, uso e bloqueio', async (t) => {
  const { dir, call, login, adminPassword } = await start(t);
  const account = { username: 'zuleica.prado', email: 'Zuleica.Prado@exemplo.com', password: 'senha-secreta-zz' };

  let r = await call('POST', '/api/auth/register', { body: account });
  assert.deepStrictEqual([r.status, r.body], [201, { status: 'pending' }]);
  r = await call('POST', '/api/auth/register', { body: account });
  assert.deepStrictEqual([r.status, r.body.code], [409, 'in_use']);
  r = await call('POST', '/api/auth/register', { body: { ...account, password: 'curta' } });
  assert.strictEqual(r.status, 400);

  r = await login(account.username, account.password);
  assert.deepStrictEqual([r.status, r.body.code, r.set], [403, 'pending', undefined]);
  r = await login(account.username, 'senha-errada-000');
  assert.deepStrictEqual([r.status, r.body.code], [401, 'invalid_credentials']);

  const initial = adminPassword();
  const first = await login('admin', initial);
  assert.strictEqual(first.body.user.must_change_password, true);
  for (const url of ['/api/stories', '/api/admin/users']) {
    r = await call('GET', url, { cookie: first.cookie });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'password_change_required']);
  }
  const change = (currentPassword, newPassword) =>
    call('POST', '/api/auth/change-password', { cookie: first.cookie, body: { currentPassword, newPassword } });
  assert.strictEqual((await change('errada-errada', 'nova-senha-do-admin')).status, 400);
  assert.strictEqual((await change(initial, initial)).status, 400);
  const other = await login('admin', initial);
  r = await change(initial, 'nova-senha-do-admin');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.user.must_change_password, false);
  const admin = r.cookie;
  assert.notStrictEqual(admin, first.cookie);
  for (const cookie of [first.cookie, other.cookie]) {
    assert.strictEqual((await call('GET', '/api/auth/me', { cookie })).status, 401);
  }
  assert.strictEqual(fs.existsSync(path.join(dir, 'admin-inicial.txt')), false);

  r = await call('GET', '/api/admin/users', { cookie: admin });
  assert.strictEqual(r.body.users[0].status, 'pending');
  assert.deepStrictEqual(Object.keys(r.body.users[0]), [
    'id', 'username', 'email', 'role', 'status', 'must_change_password', 'created_at', 'approved_at',
  ]);
  const id = r.body.users[0].id;
  const adminId = r.body.users[1].id;
  r = await call('POST', `/api/admin/users/${adminId}/block`, { cookie: admin });
  assert.strictEqual(r.status, 409);
  r = await call('POST', `/api/admin/users/${id}/approve`, { cookie: admin });
  assert.deepStrictEqual([r.status, r.body.user.status], [200, 'approved']);
  r = await call('DELETE', `/api/admin/users/${id}`, { cookie: admin });
  assert.strictEqual(r.status, 409);

  const session = await login('ZULEICA.PRADO@exemplo.com', account.password);
  assert.strictEqual(session.status, 200);
  const cookie = session.cookie;
  r = await call('GET', '/api/stories', { cookie });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.stories.length, 1);

  r = await call('POST', '/api/stories', { cookie, body: { title: 'Minha saga' } });
  assert.strictEqual(r.status, 201);
  const storyId = r.body.story?.id ?? r.body.id;
  const a = await call('POST', `/api/stories/${storyId}/nodes`, { cookie, body: { type: 'event', name: 'Início' } });
  const b = await call('POST', `/api/stories/${storyId}/nodes`, { cookie, body: { type: 'character', name: 'Ana' } });
  assert.deepStrictEqual([a.status, b.status], [201, 201]);
  r = await call('POST', `/api/stories/${storyId}/edges`, {
    cookie,
    body: { source_node_id: b.body.node.id, target_node_id: a.body.node.id, relation: 'participou_de' },
  });
  assert.strictEqual(r.status, 201, r.text);
  r = await call('GET', `/api/stories/${storyId}/export`, { cookie });
  assert.match(r.headers['content-disposition'], /minha-saga\.graph\.json/);
  r = await call('POST', `/api/stories/${storyId}/import`, { cookie, body: { mode: 'replace', graph: r.body } });
  assert.strictEqual(r.status, 200, r.text);
  r = await call('POST', `/api/stories/${storyId}/reorder-events`, { cookie, body: { orderedIds: 'x' } });
  assert.deepStrictEqual([r.status, r.body], [400, { error: 'orderedIds deve ser uma lista de IDs.' }]);
  r = await call('POST', '/api/stories', { cookie, body: {} });
  assert.deepStrictEqual([r.status, r.body], [400, { error: 'O título da história é obrigatório.' }]);
  for (const raw of ['{', 'null']) {
    r = await call('POST', '/api/stories', { cookie, raw });
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'JSON inválido no corpo da requisição.' }]);
  }
  r = await call('GET', '/api/stories/999', { cookie });
  assert.deepStrictEqual([r.status, r.body], [404, { error: 'História não encontrada.' }]);

  // Nada sensível em claro nos arquivos de contas
  for (const file of ['accounts.db', 'accounts.db-wal']) {
    const bytes = fs.readFileSync(path.join(dir, file)).toString('latin1').toLowerCase();
    for (const secret of [account.username, account.email, account.password, 'admin@storybook.local', initial, cookie.split('=')[1]]) {
      assert.ok(!bytes.includes(secret.toLowerCase()), `${file} contém dado em claro`);
    }
  }

  r = await call('POST', `/api/admin/users/${id}/block`, { cookie: admin });
  assert.strictEqual(r.body.user.status, 'blocked');
  r = await call('GET', '/api/stories', { cookie });
  assert.deepStrictEqual([r.status, r.body.code], [401, 'unauthenticated']);
  r = await login(account.username, account.password);
  assert.deepStrictEqual([r.status, r.body.code], [403, 'blocked']);
});

test('isolamento entre usuários, papéis, logout e exclusão de pendente', async (t) => {
  const { call, readyAdmin, approvedUser } = await start(t);
  const admin = await readyAdmin();
  const ana = await approvedUser(admin, 'ana');
  const bia = await approvedUser(admin, 'bia');

  const created = await call('POST', '/api/stories', { cookie: ana.cookie, body: { title: 'Segredo da Ana' } });
  const storyId = created.body.story?.id ?? created.body.id;
  const list = await call('GET', '/api/stories', { cookie: bia.cookie });
  assert.ok(!list.text.includes('Segredo'));
  const same = await call('GET', `/api/stories/${storyId}`, { cookie: bia.cookie });
  assert.strictEqual(same.status, 404);

  for (const [method, url] of [
    ['GET', '/api/admin/users'],
    ['POST', `/api/admin/users/${bia.id}/block`],
    ['DELETE', `/api/admin/users/${bia.id}`],
  ]) {
    const r = await call(method, url, { cookie: ana.cookie });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'forbidden']);
  }
  assert.strictEqual((await call('GET', '/api/admin/users')).status, 401);

  await call('POST', '/api/auth/register', { body: { username: 'caio', email: 'c@x.com', password: 'senha-do-caio' } });
  const users = (await call('GET', '/api/admin/users', { cookie: admin })).body.users;
  const caio = users.find((u) => u.username === 'caio');
  const removed = await call('DELETE', `/api/admin/users/${caio.id}`, { cookie: admin });
  assert.deepStrictEqual(removed.body, { deleted: true });

  const out = await call('POST', '/api/auth/logout', { cookie: ana.cookie });
  assert.match(out.set, /Max-Age=0/);
  assert.strictEqual((await call('GET', '/api/auth/me', { cookie: ana.cookie })).status, 401);
});

test('Content-Type, cookie, cabeçalhos e estáticos', async (t) => {
  const { call, login, adminPassword } = await start(t);
  let r = await call('POST', '/api/auth/login', {
    headers: { 'content-type': 'text/plain' },
    body: { login: 'admin', password: adminPassword() },
  });
  assert.deepStrictEqual([r.status, r.body.code], [415, 'unsupported_media_type']);
  r = await call('DELETE', '/api/stories/1', { headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.strictEqual(r.status, 415);

  r = await login('admin', adminPassword());
  assert.match(r.set, /^sb_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
  assert.strictEqual(r.headers['x-frame-options'], 'DENY');

  r = await call('GET', '/api/health');
  assert.deepStrictEqual(r.body, { ok: true, database: 'sqlite3', format: 'storybook-graph/v1' });
  assert.match(r.headers['content-security-policy'], /default-src 'self'/);
  r = await call('POST', '/api/auth/register', { raw: JSON.stringify({ username: 'a'.repeat(20000) }) });
  assert.strictEqual(r.status, 413);

  r = await call('GET', '/');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  r = await call('HEAD', '/index.html');
  assert.deepStrictEqual([r.status, r.text], [200, '']);
  assert.strictEqual((await call('POST', '/index.html')).status, 405);
  for (const url of [
    '/..%2fserver.js', '/%2e%2e%2fserver.js', '/..%5cserver.js', '/%2e%2e/server.js',
    '/..%2fpublic-x%2fa', '/%00', '/%E0%A4%A', '//[',
  ]) {
    r = await call('GET', url);
    assert.ok([400, 403, 404].includes(r.status), `${url} -> ${r.status}`);
    assert.ok(!r.text.includes('createApp'), url);
  }
  assert.strictEqual((await call('GET', '/api/health')).status, 200);
});

test('produção marca o cookie como Secure', async (t) => {
  const { login, adminPassword } = await start(t, { NODE_ENV: 'production' });
  assert.match((await login('admin', adminPassword())).set, /; Secure$/);
});

test('limites de tentativas', async (t) => {
  const { call, login, adminPassword } = await start(t, { TRUST_PROXY: '1' });
  const wrong = await Promise.all(Array.from({ length: 14 }, () => login('admin', 'errada-errada')));
  assert.strictEqual(wrong.filter((r) => r.status === 401).length, 10);
  assert.strictEqual(wrong.filter((r) => r.status === 429).length, 4);
  // usuário e e-mail contam para a mesma conta, mesmo com a senha certa
  const r = await login('admin@storybook.local', adminPassword());
  assert.deepStrictEqual([r.status, r.body.code], [429, 'rate_limited']);
  assert.ok(Number(r.headers['retry-after']) > 0);

  const register = (n, ip) =>
    call('POST', '/api/auth/register', {
      headers: { 'x-forwarded-for': `9.9.9.9, ${ip}` },
      body: { username: `user${n}`, email: `u${n}@x.com`, password: 'senha-bem-longa' },
    });
  for (let i = 0; i < 5; i++) assert.strictEqual((await register(i, '1.1.1.1')).status, 201);
  assert.strictEqual((await register(5, '1.1.1.1')).status, 429);
  assert.strictEqual((await register(6, '2.2.2.2')).status, 201);
});
