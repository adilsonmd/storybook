#!/usr/bin/env node
/**
 * Redefine a senha de um usuário: node scripts/redefinir-senha.js <usuario>
 * A senha provisória aparece só neste terminal.
 */

const fs = require('node:fs');
const path = require('node:path');
const { loadMasterKey } = require('../lib/crypto');
const { openAccounts } = require('../lib/accounts');

async function main() {
  const login = process.argv[2];
  if (!login) throw new Error('Uso: node scripts/redefinir-senha.js <usuario>');

  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  if (!fs.existsSync(path.join(dataDir, 'accounts.db'))) {
    throw new Error(`Nenhuma base de contas em ${dataDir}. Confira DATA_DIR.`);
  }

  const accounts = openAccounts({ dataDir, crypto: loadMasterKey({ dataDir }) });
  try {
    const result = await accounts.resetPassword(login);
    if (!result) throw new Error('Usuário não encontrado.');
    console.log(`Usuário:          ${result.username}`);
    console.log(`Senha provisória: ${result.password}`);
    console.log('As sessões foram encerradas; a troca da senha será exigida no próximo login.');
  } finally {
    accounts.close();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
