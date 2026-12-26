/**
 * crypto.js — Chave mestra, cifragem de campos, índice cego e hash de senhas.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MIN_SECRET = 32;
const ARGON = { memory: 19456, passes: 2, parallelism: 1 };
const TAG_LENGTH = 32;
const SALT_LENGTH = 16;
const MAX_HASHES = 2;

function loadMasterKey({ dataDir, env = process.env }) {
  let secret = String(env.APP_SECRET || '').trim();

  if (secret) {
    if (secret.length < MIN_SECRET) {
      throw new Error(`APP_SECRET precisa ter pelo menos ${MIN_SECRET} caracteres.`);
    }
  } else {
    if (env.NODE_ENV === 'production') {
      throw new Error(
        'APP_SECRET não definida. Em produção ela é obrigatória. Gere uma com:\n' +
          '  node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'hex\'))"\n' +
          'e guarde em local seguro: sem ela os dados das contas não podem ser lidos.'
      );
    }
    secret = readOrCreateKeyFile(dataDir);
  }

  return createFieldCrypto(Buffer.from(secret, 'utf8'));
}

function readOrCreateKeyFile(dataDir) {
  const file = path.join(dataDir, 'secret.key');
  fs.mkdirSync(dataDir, { recursive: true });

  if (!fs.existsSync(file)) {
    // Uma chave nova sobre uma base existente tornaria as contas ilegíveis
    if (fs.existsSync(path.join(dataDir, 'accounts.db'))) {
      throw new Error(`Há contas em ${dataDir}, mas falta a chave: defina APP_SECRET ou restaure secret.key.`);
    }
    try {
      fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  const secret = fs.readFileSync(file, 'utf8').trim();
  if (secret.length < MIN_SECRET) throw new Error(`Chave inválida em ${file}.`);
  return secret;
}

function createFieldCrypto(master) {
  const derive = (info) => Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), info, 32));
  const encKey = derive('enc');
  const idxKey = derive('idx');

  function encryptField(text, context) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return ['v1', iv, cipher.getAuthTag(), data]
      .map((part) => (Buffer.isBuffer(part) ? part.toString('base64url') : part))
      .join('.');
  }

  function decryptField(value, context) {
    const parts = String(value).split('.');
    const [iv, tag, data] = parts.slice(1).map((part) => Buffer.from(part, 'base64url'));
    if (parts.length !== 4 || parts[0] !== 'v1' || iv.length !== 12 || tag.length !== 16) {
      throw new TypeError('Campo cifrado em formato inválido.');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  }

  function blindIndex(text, context) {
    return crypto.createHmac('sha256', idxKey).update(`${context}\0${text}`, 'utf8').digest('base64url');
  }

  return { encryptField, decryptField, blindIndex, hashPassword, verifyPassword, dummyHash };
}

// Limita os cálculos simultâneos de Argon2 para não esgotar a memória
let running = 0;
const waiting = [];

async function argon2id(password, salt, params, tagLength) {
  if (running >= MAX_HASHES) await new Promise((resolve) => waiting.push(resolve));
  else running++;

  try {
    return await new Promise((resolve, reject) => {
      crypto.argon2(
        'argon2id',
        { message: Buffer.from(password, 'utf8'), nonce: salt, tagLength, ...params },
        (err, key) => (err ? reject(err) : resolve(key))
      );
    });
  } finally {
    // A vaga passa direto para o próximo da fila
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

function formatPhc(salt, key) {
  const b64 = (buf) => buf.toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${ARGON.memory},t=${ARGON.passes},p=${ARGON.parallelism}$${b64(salt)}$${b64(key)}`;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_LENGTH);
  return formatPhc(salt, await argon2id(password, salt, ARGON, TAG_LENGTH));
}

async function verifyPassword(password, stored) {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(stored);
  if (!match) return false;
  const params = { memory: Number(match[1]), passes: Number(match[2]), parallelism: Number(match[3]) };
  const salt = Buffer.from(match[4], 'base64');
  const expected = Buffer.from(match[5], 'base64');
  const actual = await argon2id(password, salt, params, expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Hash que nenhuma senha satisfaz: iguala o tempo de resposta de contas inexistentes
function dummyHash() {
  return formatPhc(crypto.randomBytes(SALT_LENGTH), crypto.randomBytes(TAG_LENGTH));
}

module.exports = { loadMasterKey, hashPassword, verifyPassword };
