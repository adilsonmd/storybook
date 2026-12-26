/**
 * user-bases.js — Uma base SQLite separada por usuário, aberta sob demanda.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('./store');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createUserBases({ dataDir, maxOpen = 50 }) {
  const open = new Map(); // ordem de inserção = da menos para a mais usada

  function normalize(userId) {
    if (typeof userId !== 'string' || !UUID.test(userId)) {
      throw new Error('Identificador de usuário inválido.');
    }
    return userId.toLowerCase();
  }

  const userDir = (id) => path.join(dataDir, 'users', id);

  function forUser(userId) {
    const id = normalize(userId);
    let store = open.get(id);
    if (store) {
      open.delete(id);
    } else {
      store = openStore({
        dir: userDir(id),
        fileLabel: `data/users/${id}/stories`,
        seedIfNew: true,
      });
    }
    open.set(id, store);

    while (open.size > maxOpen) {
      const [oldestId, oldest] = open.entries().next().value;
      open.delete(oldestId);
      oldest.close();
    }
    return store;
  }

  function adoptLegacy(userId) {
    const id = normalize(userId);
    const legacy = path.join(dataDir, 'storybook.db');
    const target = path.join(userDir(id), 'storybook.db');
    if (!fs.existsSync(legacy) || fs.existsSync(target)) return false;

    fs.mkdirSync(userDir(id), { recursive: true });
    const tmp = `${target}.adopt.tmp`;
    // sobras de uma cópia interrompida
    fs.rmSync(tmp, { force: true });
    fs.rmSync(`${tmp}-journal`, { force: true });

    // Somente leitura: não faz checkpoint nem altera a base antiga.
    const source = new DatabaseSync(legacy, { readOnly: true });
    try {
      source.prepare('VACUUM INTO ?').run(tmp);
    } finally {
      source.close();
    }
    fs.renameSync(tmp, target);

    forUser(id).rewriteJsonFiles();
    return true;
  }

  function closeAll() {
    for (const store of open.values()) store.close();
    open.clear();
  }

  return { forUser, adoptLegacy, closeAll };
}

module.exports = { createUserBases };
