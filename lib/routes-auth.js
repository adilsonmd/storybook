/**
 * routes-auth.js — Rotas /api/auth/* e /api/admin/*, e a exigência de sessão.
 */

const { validateUsername, validateEmail, validatePassword } = require('./accounts');
const { createRateLimiter } = require('./rate-limit');
const { HttpError, sendJson, readJsonBody, getSessionToken, sessionCookie, clientIp } = require('./http');

const MAX_AUTH_BODY = 16 * 1024;
const QUARTER_HOUR = 15 * 60 * 1000;
const RESERVED_ATTEMPTS = 3;

function createAuthRoutes({ accounts, env }) {
  // Por conta e IP: errar a senha de alguém não trava o dono em outro endereço.
  // O teto geral da conta, bem mais alto, freia ataques vindos de muitos IPs.
  const loginByAccountIp = createRateLimiter({ limit: 10, windowMs: QUARTER_HOUR });
  const loginByAccount = createRateLimiter({ limit: 100, windowMs: QUARTER_HOUR });
  const loginByIp = createRateLimiter({ limit: 30, windowMs: QUARTER_HOUR });
  const registerByIp = createRateLimiter({ limit: 5, windowMs: 60 * 60 * 1000 });
  const passwordByUser = createRateLimiter({ limit: 10, windowMs: QUARTER_HOUR });

  const rateLimited = (seconds) =>
    new HttpError(429, 'rate_limited', 'Muitas tentativas. Aguarde um pouco e tente de novo.', {
      'Retry-After': String(seconds),
    });

  /** Sessão válida de conta aprovada; relida do banco a cada chamada. */
  function requireUser(req, { admin = false, allowPasswordChange = false } = {}) {
    const user = accounts.getSessionUser(getSessionToken(req, env));
    if (!user) throw new HttpError(401, 'unauthenticated', 'Faça login para continuar.');
    if (admin && user.role !== 'admin') {
      throw new HttpError(403, 'forbidden', 'Acesso restrito ao administrador.');
    }
    if (user.must_change_password && !allowPasswordChange) {
      throw new HttpError(403, 'password_change_required', 'Troque a senha provisória para continuar.');
    }
    return user;
  }

  const readBody = async (req) => {
    const body = await readJsonBody(req, MAX_AUTH_BODY);
    return typeof body === 'object' ? body : {};
  };

  const withCookie = (session) => ({ 'Set-Cookie': sessionCookie(env, session.token, session.maxAge) });

  async function register(req, res) {
    const body = await readBody(req);
    const data = {
      username: validateUsername(body.username),
      email: validateEmail(body.email),
      password: validatePassword(body.password),
    };
    const wait = registerByIp.take(clientIp(req, env));
    if (wait) throw rateLimited(wait);
    await accounts.register(data);
    sendJson(res, 201, { status: 'pending' });
  }

  async function login(req, res) {
    const { login: name, password } = await readBody(req);
    if (typeof name !== 'string' || typeof password !== 'string' || !name || !password || password.length > 128) {
      throw new HttpError(401, 'invalid_credentials', 'Usuário ou senha inválidos.');
    }

    const ip = clientIp(req, env);
    const ipWait = loginByIp.take(ip);
    if (ipWait) throw rateLimited(ipWait);
    const account = accounts.loginKey(name);
    const accountIp = `${account}|${ip}`;
    const pairWait = loginByAccountIp.take(accountIp);
    const globalWait = pairWait ? 0 : loginByAccount.take(account);
    // Mesmo com o teto geral estourado, cada IP tem as próprias primeiras
    // tentativas: terceiros não conseguem trancar o dono da conta do lado de fora
    if (pairWait || (globalWait && loginByAccountIp.count(accountIp) > RESERVED_ATTEMPTS)) {
      if (!pairWait) loginByAccountIp.undo(accountIp);
      loginByIp.undo(ip);
      throw rateLimited(pairWait || globalWait);
    }

    const user = await accounts.verifyLogin(name, password);
    if (!user) throw new HttpError(401, 'invalid_credentials', 'Usuário ou senha inválidos.');
    loginByIp.undo(ip);
    loginByAccountIp.reset(accountIp);
    if (!globalWait) loginByAccount.undo(account);

    if (user.status === 'pending') {
      throw new HttpError(403, 'pending', 'Seu cadastro ainda aguarda a aprovação do administrador.');
    }
    if (user.status !== 'approved') {
      throw new HttpError(403, 'blocked', 'Seu acesso está bloqueado.');
    }

    accounts.deleteSession(getSessionToken(req, env));
    sendJson(res, 200, { user }, withCookie(accounts.createSession(user.id)));
  }

  async function changePassword(req, res) {
    requireUser(req, { allowPasswordChange: true });
    const body = await readBody(req);
    const user = requireUser(req, { allowPasswordChange: true });
    const newPassword = validatePassword(body.newPassword);
    const current = typeof body.currentPassword === 'string' ? body.currentPassword.slice(0, 129) : '';

    const wait = passwordByUser.take(user.id);
    if (wait) throw rateLimited(wait);
    let result;
    try {
      result = await accounts.changePassword(getSessionToken(req, env), current, newPassword);
    } catch (err) {
      if (err.code !== 'invalid_credentials') passwordByUser.undo(user.id);
      throw err;
    }
    passwordByUser.reset(user.id);
    sendJson(res, 200, { user: result.user }, withCookie(result.session));
  }

  async function handleAdmin(req, res, method, p) {
    requireUser(req, { admin: true });

    if (method === 'GET' && p === '/api/admin/users') {
      return sendJson(res, 200, { users: accounts.listUsers() });
    }

    const match = p.match(/^\/api\/admin\/users\/([0-9a-f-]{36})(\/approve|\/block)?$/);
    const action = match && (match[2] || '');
    const known = match && ((method === 'POST' && action) || (method === 'DELETE' && !action));
    if (!known) throw new HttpError(404, undefined, 'Rota da API não encontrada.');

    await readBody(req);
    const admin = requireUser(req, { admin: true });
    const id = match[1];

    if (action === '/approve') return sendJson(res, 200, { user: accounts.approveUser(admin.id, id) });
    if (action === '/block') return sendJson(res, 200, { user: accounts.blockUser(id) });
    accounts.deletePendingUser(id);
    return sendJson(res, 200, { deleted: true });
  }

  /** Trata a rota se for de autenticação ou administração; devolve false caso contrário. */
  async function handle(req, res, method, p) {
    if (method === 'POST' && p === '/api/auth/register') await register(req, res);
    else if (method === 'POST' && p === '/api/auth/login') await login(req, res);
    else if (method === 'POST' && p === '/api/auth/logout') {
      accounts.deleteSession(getSessionToken(req, env));
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(env, '', 0) });
    } else if (method === 'GET' && p === '/api/auth/me') {
      sendJson(res, 200, { user: requireUser(req, { allowPasswordChange: true }) });
    } else if (method === 'POST' && p === '/api/auth/change-password') await changePassword(req, res);
    else if (p === '/api/admin' || p.startsWith('/api/admin/')) await handleAdmin(req, res, method, p);
    else return false;
    return true;
  }

  return { handle, requireUser };
}

module.exports = { createAuthRoutes };
