/**
 * accounts.js — Contas, sessões e fluxo de aprovação (accounts.db).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;
const MAX_PENDING = 200;

class AccountError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AccountError';
    this.status = status;
    this.code = code;
  }
}

const invalid = (message) => new AccountError(400, 'validation', message);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function validateUsername(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{3,32}$/.test(value)) {
    throw invalid('O nome de usuário deve ter de 3 a 32 caracteres: letras sem acento, números, ponto, hífen ou sublinhado.');
  }
  return value;
}

function validateEmail(value) {
  const email = typeof value === 'string' ? value.trim() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw invalid('Informe um e-mail válido.');
  }
  return email;
}

function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 128) {
    throw invalid('A senha deve ter de 10 a 128 caracteres.');
  }
  return value;
}

function openAccounts({ dataDir, crypto: box, now = Date.now, env = process.env, maxPending = MAX_PENDING }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const adminFile = path.join(dataDir, 'admin-inicial.txt');
  const db = new DatabaseSync(path.join(dataDir, 'accounts.db'));

  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS users (
        id                   TEXT PRIMARY KEY,
        username_enc         TEXT NOT NULL,
        username_idx         TEXT NOT NULL UNIQUE,
        email_enc            TEXT NOT NULL,
        email_idx            TEXT NOT NULL UNIQUE,
        password_hash        TEXT NOT NULL,
        role                 TEXT NOT NULL CHECK (role IN ('user', 'admin')),
        status               TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'blocked')),
        must_change_password INTEGER NOT NULL DEFAULT 0,
        created_at           TEXT NOT NULL,
        approved_at          TEXT,
        approved_by          TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    checkKey();
  } catch (err) {
    db.close();
    throw err;
  }

  let lastPurge = 0;

  // Falha na partida se a chave não for a mesma que cifrou a base
  function checkKey() {
    db.prepare("INSERT OR IGNORE INTO meta (name, value) VALUES ('key_check', ?)").run(
      box.encryptField('ok', 'meta.key_check')
    );
    const row = db.prepare("SELECT value FROM meta WHERE name = 'key_check'").get();
    try {
      box.decryptField(row.value, 'meta.key_check');
    } catch {
      throw new Error('A chave (APP_SECRET ou secret.key) não é a mesma usada para cifrar accounts.db.');
    }
  }

  const isoNow = () => new Date(now()).toISOString();
  const getRow = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const usernameIdx = (value) => box.blindIndex(value.toLowerCase(), 'users.username');
  const emailIdx = (value) => box.blindIndex(value.trim().toLowerCase(), 'users.email');

  function findRow(login) {
    const text = String(login).trim();
    if (!text || text.length > 254) return undefined;
    return text.includes('@')
      ? db.prepare('SELECT * FROM users WHERE email_idx = ?').get(emailIdx(text))
      : db.prepare('SELECT * FROM users WHERE username_idx = ?').get(usernameIdx(text));
  }

  function toUser(row) {
    return {
      id: row.id,
      username: box.decryptField(row.username_enc, `users.username:${row.id}`),
      email: box.decryptField(row.email_enc, `users.email:${row.id}`),
      role: row.role,
      status: row.status,
      must_change_password: Boolean(row.must_change_password),
      created_at: row.created_at,
      approved_at: row.approved_at,
    };
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function insertUser({ username, email, passwordHash, role, status, mustChange }) {
    const id = crypto.randomUUID();
    const createdAt = isoNow();
    try {
      db.prepare(`
        INSERT INTO users (id, username_enc, username_idx, email_enc, email_idx, password_hash,
                           role, status, must_change_password, created_at, approved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        box.encryptField(username, `users.username:${id}`),
        usernameIdx(username),
        box.encryptField(email, `users.email:${id}`),
        emailIdx(email),
        passwordHash,
        role,
        status,
        mustChange ? 1 : 0,
        createdAt,
        status === 'approved' ? createdAt : null
      );
    } catch (err) {
      if (err.code === 'ERR_SQLITE_ERROR' && /UNIQUE constraint/.test(err.message)) {
        throw new AccountError(409, 'in_use', 'Nome de usuário ou e-mail já está em uso.');
      }
      throw err;
    }
    return id;
  }

  async function ensureAdmin() {
    const findAdmin = () =>
      db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, id LIMIT 1").get();

    const existing = findAdmin();
    if (existing) return { created: false, adminId: existing.id, passwordFile: null };

    const username = validateUsername(env.ADMIN_USERNAME || 'admin');
    const email = validateEmail(env.ADMIN_EMAIL || 'admin@storybook.local');
    const generated = !env.ADMIN_PASSWORD;
    const password = generated ? randomPassword() : validatePassword(env.ADMIN_PASSWORD);
    const passwordHash = await box.hashPassword(password);

    return transaction(() => {
      const raced = findAdmin();
      if (raced) return { created: false, adminId: raced.id, passwordFile: null };

      const id = insertUser({ username, email, passwordHash, role: 'admin', status: 'approved', mustChange: true });
      if (generated) {
        fs.rmSync(adminFile, { force: true });
        fs.writeFileSync(
          adminFile,
          `Usuário: ${username}\nSenha provisória: ${password}\n\nTroque a senha no primeiro acesso; este arquivo será apagado.\n`,
          { mode: 0o600 }
        );
        db.prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('initial_admin', ?)").run(id);
      }
      return { created: true, adminId: id, passwordFile: generated ? adminFile : null };
    });
  }

  function removeAdminFile(userId) {
    const row = db.prepare("SELECT value FROM meta WHERE name = 'initial_admin'").get();
    if (row?.value === userId) fs.rmSync(adminFile, { force: true });
  }

  function checkPendingRoom() {
    const { total } = db.prepare("SELECT COUNT(*) AS total FROM users WHERE status = 'pending'").get();
    if (total >= maxPending) {
      throw new AccountError(503, 'pending_full', 'Há muitos cadastros aguardando aprovação. Tente novamente mais tarde.');
    }
  }

  async function register({ username, email, password }) {
    checkPendingRoom(); // evita gastar o Argon2 à toa
    const passwordHash = await box.hashPassword(password);
    checkPendingRoom(); // sem await até o insert: cadastros simultâneos não furam o teto
    insertUser({ username, email, passwordHash, role: 'user', status: 'pending', mustChange: false });
  }

  // Chave de limite de tentativas: a mesma conta por usuário ou e-mail
  function loginKey(login) {
    const row = findRow(login);
    return row ? row.id : box.blindIndex(String(login).trim().toLowerCase(), 'login');
  }

  /** Devolve o usuário quando a senha confere (em qualquer status), senão null. */
  async function verifyLogin(login, password) {
    const row = findRow(login);
    const ok = await box.verifyPassword(password, row ? row.password_hash : box.dummyHash());
    if (!row || !ok) return null;
    // Relê: a conta pode ter mudado enquanto o hash era calculado
    const current = getRow(row.id);
    if (!current || current.password_hash !== row.password_hash) return null;
    return toUser(current);
  }

  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const createdAt = now();
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, createdAt, createdAt + SESSION_TTL_MS);
    return { token, maxAge: SESSION_TTL_MS / 1000 };
  }

  function getSessionUser(token) {
    const time = now();
    if (time - lastPurge >= PURGE_INTERVAL_MS) {
      lastPurge = time;
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(time);
    }
    if (!token) return null;
    const row = db.prepare(`
      SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'approved'
    `).get(sha256(token), time);
    return row ? toUser(row) : null;
  }

  function deleteSession(token) {
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  const deleteUserSessions = (userId) => db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);

  async function changePassword(token, currentPassword, newPassword) {
    const user = getSessionUser(token);
    const expired = new AccountError(401, 'unauthenticated', 'Faça login para continuar.');
    if (!user) throw expired;

    const oldHash = getRow(user.id).password_hash;
    if (!(await box.verifyPassword(currentPassword, oldHash))) {
      throw new AccountError(400, 'invalid_credentials', 'A senha atual está incorreta.');
    }
    if (currentPassword === newPassword) throw invalid('A nova senha precisa ser diferente da atual.');
    const newHash = await box.hashPassword(newPassword);

    const session = transaction(() => {
      // Sessão encerrada ou senha redefinida durante o cálculo invalida a troca
      if (!getSessionUser(token) || getRow(user.id).password_hash !== oldHash) throw expired;
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, user.id);
      deleteUserSessions(user.id);
      return createSession(user.id);
    });

    removeAdminFile(user.id);
    return { user: toUser(getRow(user.id)), session };
  }

  /** Para o script de linha de comando: devolve a senha provisória, ou null se não achar. */
  async function resetPassword(login) {
    const row = findRow(login);
    if (!row) return null;
    const password = randomPassword();
    const passwordHash = await box.hashPassword(password);
    transaction(() => {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(passwordHash, row.id);
      deleteUserSessions(row.id);
    });
    removeAdminFile(row.id);
    return { username: toUser(row).username, password };
  }

  function listUsers() {
    return db
      .prepare("SELECT * FROM users ORDER BY status <> 'pending', created_at, id")
      .all()
      .map(toUser);
  }

  // Alvo das ações de administração: relido dentro da transação, nunca um admin
  function managedRow(id) {
    const row = getRow(id);
    if (!row) throw new AccountError(404, 'not_found', 'Usuário não encontrado.');
    if (row.role === 'admin') {
      throw new AccountError(409, 'conflict', 'Contas de administrador não podem ser alteradas por aqui.');
    }
    return row;
  }

  function approveUser(adminId, id) {
    return transaction(() => {
      if (managedRow(id).status !== 'approved') {
        db.prepare("UPDATE users SET status = 'approved', approved_at = ?, approved_by = ? WHERE id = ?")
          .run(isoNow(), adminId, id);
      }
      return toUser(getRow(id));
    });
  }

  function blockUser(id) {
    return transaction(() => {
      managedRow(id);
      db.prepare("UPDATE users SET status = 'blocked' WHERE id = ?").run(id);
      deleteUserSessions(id);
      return toUser(getRow(id));
    });
  }

  function deletePendingUser(id) {
    transaction(() => {
      if (managedRow(id).status !== 'pending') {
        throw new AccountError(409, 'conflict', 'Só cadastros pendentes podem ser excluídos.');
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
    });
  }

  return {
    ensureAdmin,
    register,
    loginKey,
    verifyLogin,
    createSession,
    getSessionUser,
    deleteSession,
    changePassword,
    resetPassword,
    listUsers,
    approveUser,
    blockUser,
    deletePendingUser,
    close: () => db.close(),
  };
}

function randomPassword() {
  return crypto.randomBytes(15).toString('base64url');
}

module.exports = { openAccounts, AccountError, validateUsername, validateEmail, validatePassword };
