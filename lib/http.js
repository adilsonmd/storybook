/**
 * http.js — Respostas, leitura de corpo, cookies e arquivos estáticos.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 4 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

// Secure ligado em produção; COOKIE_SECURE=0 desliga e =1 força
const isSecure = (env) =>
  env.COOKIE_SECURE === '1' || (env.NODE_ENV === 'production' && env.COOKIE_SECURE !== '0');

// Com Secure, o prefixo __Host- impede que outro subdomínio plante o cookie
const cookieName = (env) => (isSecure(env) ? '__Host-sb_session' : 'sb_session');

// Cliente desistiu no meio do envio: não há a quem responder nem o que registrar
class AbortedError extends Error {}

function setSecurityHeaders(res, env) {
  if (isSecure(env)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message, code, headers) {
  sendJson(res, statusCode, code ? { error: message, code } : { error: message }, headers);
}

function readJsonBody(req, maxBytes = MAX_BODY) {
  const huge = maxBytes >= 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        if (huge) {
          reject(new Error('Corpo da requisição excede 4 MB.'));
          req.destroy();
        }
        chunks.length = 0; // corpos pequenos: descarta o resto e responde 413 no fim
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (totalBytes > maxBytes) {
        reject(new HttpError(413, 'payload_too_large', 'Corpo da requisição grande demais.'));
        return;
      }
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body === null) throw new Error('corpo nulo');
        resolve(body);
      } catch {
        reject(new Error('JSON inválido no corpo da requisição.'));
      }
    });

    req.on('error', () => reject(new AbortedError()));
  });
}

function getSessionToken(req, env) {
  const expected = cookieName(env);
  for (const part of String(req.headers.cookie || '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === expected && value) return value;
  }
  return null;
}

function sessionCookie(env, token, maxAge) {
  const secure = isSecure(env);
  return `${cookieName(env)}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

// Chave de limite por origem: IPv6 pelo prefixo /64 (um cliente controla o bloco
// inteiro); IPv4 mapeado em IPv6 vira IPv4.
function ipKey(address) {
  const ip = address.split('%')[0];
  if (!net.isIPv6(ip)) return address;
  // URL normaliza para hexadecimal, sem sufixo IPv4
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
    const [a, b] = groups.slice(6).map((g) => parseInt(g, 16));
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

function clientIp(req, env) {
  if (env.TRUST_PROXY === '1') {
    const last = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (last) return ipKey(last);
  }
  return ipKey(req.socket.remoteAddress || '');
}

function sendText(res, statusCode, text, headers = {}) {
  res.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(text);
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendText(res, 405, 'Método não permitido', { Allow: 'GET, HEAD' });
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, 'Endereço inválido');
  }
  if (decoded.includes('\0')) return sendText(res, 400, 'Endereço inválido');

  const fullPath = path.join(PUBLIC_DIR, decoded === '/' ? '/index.html' : decoded);
  const relative = path.relative(PUBLIC_DIR, fullPath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return sendText(res, 403, 'Acesso negado');
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      if (['ENOENT', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL'].includes(err.code)) {
        return sendText(res, 404, 'Arquivo não encontrado');
      }
      return sendText(res, 500, 'Erro interno ao ler arquivo');
    }

    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': content.length,
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  });
}

module.exports = {
  HttpError,
  AbortedError,
  setSecurityHeaders,
  sendJson,
  sendError,
  readJsonBody,
  getSessionToken,
  sessionCookie,
  clientIp,
  ipKey,
  serveStatic,
};
