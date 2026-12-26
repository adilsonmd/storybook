# Arquitetura: usuários, login e bases separadas

Node.js >= 24.7, **zero dependências externas** (`node:http`, `node:sqlite`, `node:crypto`), front em JS puro. CommonJS.
Textos de interface, erros e comentários em português do Brasil.

## Arquivos em `DATA_DIR`

```text
accounts.db                      contas e sessões
secret.key                       chave mestra, só quando APP_SECRET não é definida (nunca em produção)
admin-inicial.txt                senha provisória do admin; apagado quando ela é trocada
users/<user_id>/storybook.db     base relacional (stories, nodes, edges) de um único usuário
users/<user_id>/stories/*.graph.json   espelho JSON das histórias desse usuário
storybook.db, stories/           base antiga, de antes dos usuários; nunca é alterada nem apagada
```

## Módulos

### `lib/graph-parser.js`
`parseGraph(input)` recebe texto ou objeto e devolve `{ story, nodes, edges, warnings }`.
- Erro estrutural lança `GraphParseError` (mensagem clara, com linha/coluna quando o texto não é JSON): raiz que não é objeto, `format` presente e diferente de `storybook-graph/v1`, `story` que não é objeto, `nodes`/`edges` presentes e que não são listas, mais de 5.000 nós ou 10.000 arestas, objeto no lugar de texto ou número.
- Problema em um item isolado **não** derruba a importação: o item é ignorado, como sempre foi, e entra em `warnings` (`{ path: "nodes[3]", message }`). Casos: nó sem nome ou com tipo inválido, key repetida no arquivo, aresta sem relação, ponta ausente, ligação de um nó com ele mesmo.
- Uma aresta pode apontar para uma key que já existe no banco e não está no arquivo; quem confere isso é o store.
- Campos desconhecidos são ignorados.

### `lib/store.js`
`openStore({ dir, fileLabel, seedIfNew })` devolve um objeto com **todas** as funções que `db.js` exportava, com a mesma assinatura e o mesmo resultado, presas à base `dir/storybook.db`, mais `close()`.
- Nenhum estado global entre bases. Tabelas idênticas às anteriores; só há índices a mais.
- A importação resolve keys repetidas e ligações duplicadas em memória (tempo linear) e devolve no máximo 200 avisos mais um resumo.
- `json_file` = `${fileLabel}/<slug>.graph.json`.
- `seedIfNew`: cria a história de exemplo só quando o arquivo do banco ainda não existia.
- Importações passam por `parseGraph`. O resultado continua `{ stats, story }`, com `stats.warnings` a mais.
- `replace` sem `nodes` em lista é recusado antes de apagar qualquer coisa.
- `createStoryFromGraphJson` valida antes de criar a história (falha não deixa história vazia).

### `lib/user-bases.js`
`createUserBases({ dataDir, maxOpen = 50 })` devolve `{ forUser(userId), adoptLegacy(userId), closeAll() }`.
- `userId` precisa ser UUID; qualquer outra coisa lança erro (evita path traversal).
- `forUser` abre sob demanda, com `seedIfNew: true` e `fileLabel: data/users/<id>/stories`, e fecha a menos usada acima de `maxOpen`.
- `adoptLegacy(userId)`: se existe `DATA_DIR/storybook.db` e esse usuário ainda não tem base, copia com `VACUUM INTO` (arquivo temporário + rename) e regrava os espelhos JSON. Devolve `true` se copiou. A base antiga fica intacta.

### `lib/crypto.js`
- `loadMasterKey({ dataDir, env })`: `APP_SECRET` (mínimo 32 caracteres). Sem ela: em `NODE_ENV=production` lança erro explicando como gerar; fora disso cria/lê `secret.key`. Subchaves separadas por HKDF-SHA256 (`enc`, `idx`).
- `encryptField(texto, contexto)` / `decryptField(valor, contexto)`: AES-256-GCM, IV aleatório de 12 bytes, formato `v1.<iv>.<tag>.<dados>` em base64url; `contexto` (`users.email:<id>`) vai como AAD.
- `blindIndex(texto, contexto)`: HMAC-SHA256, para busca e unicidade sem expor o valor.
- `hashPassword` / `verifyPassword`: **Argon2id** assíncrono, m=19456 KiB, t=2, p=1, sal de 16 bytes, saída de 32, formato PHC, comparação em tempo constante, no máximo 2 cálculos simultâneos.

### `lib/accounts.js`
`openAccounts({ dataDir, crypto, now })`. Tabelas:
- `users(id UUID, username_enc, username_idx UNIQUE, email_enc, email_idx UNIQUE, password_hash, role 'user'|'admin', status 'pending'|'approved'|'blocked', must_change_password, created_at, approved_at, approved_by)`
- `sessions(token_hash PK, user_id FK ON DELETE CASCADE, created_at, expires_at)`: token de 32 bytes aleatórios, só o SHA-256 fica no banco; validade de 7 dias.

Nome de usuário: 3 a 32, `[A-Za-z0-9._-]`, sem diferenciar maiúsculas no índice. E-mail: até 254, formato básico, minúsculas no índice. Senha: 10 a 128 caracteres.
`ensureAdmin()`: sem nenhum admin, cria com `ADMIN_USERNAME` (padrão `admin`), `ADMIN_EMAIL` (padrão `admin@storybook.local`), senha de `ADMIN_PASSWORD` ou aleatória gravada em `admin-inicial.txt`; sempre com `must_change_password`. A senha **nunca** vai para o console.

### `server.js`
Exporta `createApp({ dataDir, env })` → `{ server, close }`; só escuta a porta quando executado direto. Na partida: `ensureAdmin()` e `adoptLegacy(adminId)`.

## API

Erros: `{ error: "mensagem", code?: "..." }`.

| Rota | Resposta |
|---|---|
| `POST /api/auth/register` `{username,email,password}` | 201 `{status:"pending"}`; 400 validação; 409 `in_use` (não diz qual dos dois); 503 `pending_full` com 200 cadastros pendentes |
| `POST /api/auth/login` `{login,password}` (login = usuário ou e-mail) | 200 `{user}` + cookie; 401 `invalid_credentials`; 403 `pending` ou `blocked` (só com a senha certa); 429 `rate_limited` + `Retry-After` |
| `POST /api/auth/logout` | 200 `{ok:true}`, apaga a sessão |
| `GET /api/auth/me` | 200 `{user}`; 401 `unauthenticated` |
| `POST /api/auth/change-password` `{currentPassword,newPassword}` | 200 `{user}`; encerra as outras sessões e troca o token |
| `GET /api/admin/users` | 200 `{users:[...]}`, pendentes primeiro |
| `POST /api/admin/users/:id/approve` | 200 `{user}` (também desbloqueia) |
| `POST /api/admin/users/:id/block` | 200 `{user}`, encerra as sessões |
| `DELETE /api/admin/users/:id` | 200 `{deleted:true}`; só para `pending` (409 nos demais) |

`user` = `{id, username, email, role, status, must_change_password, created_at, approved_at}`. Nunca inclui hash.
Admin não altera a própria conta nem a de outro admin por essas rotas (409).

As rotas atuais de `/api/stories`, `/api/nodes` e `/api/edges` ficam **iguais** em caminho, corpo e resposta, agora exigindo sessão `approved` e usando só a base do usuário logado. Sem sessão: 401 `unauthenticated`. Com `must_change_password`: 403 `password_change_required`. `/api/admin/*` para não admin: 403 `forbidden`. `/api/health` continua pública.

## Segurança HTTP
- Cookie `sb_session`: `HttpOnly; SameSite=Strict; Path=/; Max-Age`; `Secure` em produção (`COOKIE_SECURE=0` desliga, `=1` força). Com `Secure`, o nome é `__Host-sb_session` (só ele é lido) e todas as respostas levam `Strict-Transport-Security: max-age=31536000`.
- Todo método que altera dados exige `Content-Type: application/json` (415 `unsupported_media_type`): força preflight e barra CSRF.
- Limites em memória: login, a cada 15 min: 10 falhas por conta vindas do mesmo IP, 30 por IP e 100 por conta no total (estourado o total, cada IP ainda tem as próprias 3 primeiras tentativas); cadastro, 5 por IP por hora. IP vem do socket; com `TRUST_PROXY=1`, do último item de `X-Forwarded-For`. IPv6 conta pelo prefixo /64; IPv4 mapeado vira IPv4.
- Login de conta inexistente gasta um Argon2 falso (mesmo tempo de resposta).
- Status e papel são relidos do banco a cada requisição.
- Cabeçalhos em tudo: CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`.
- Corpo de `/api/auth/*`: até 16 KB; demais rotas: até 4 MB; cada história: até 3 milhões de caracteres (heap do contêiner: 256 MB). Envio abortado pelo cliente não é registrado como erro. Erro inesperado: 500 genérico, detalhe só no log, sem dados pessoais.
