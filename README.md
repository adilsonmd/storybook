# StoryBook — Crônicas em Grafo

Sistema web minimalista, com visual de página de livro e fonte serifada, para registrar histórias e organizar **acontecimentos** (em ordem cronológica), **personagens** e **locais** em formato de **grafo**.

## Destaques

- **Biblioteca de Histórias**: cadastre quantas histórias quiser com título, epígrafe, autor, gênero e sinopse.
- **Cronologia**: linha do tempo ordenada por `chrono_order` com reordenação rápida (↑ / ↓) e rótulos de data/época.
- **Grafo Interativo**: visualização dinâmica em HTML5 Canvas — arraste nós, dê zoom, filtre por tipo e inspecione conexões.
- **Catálogo**: índice separado de personagens, locais e acontecimentos com busca instantânea.
- **Login com aprovação**: qualquer pessoa pode se cadastrar, mas só entra depois que o administrador aprova.
- **Uma base por usuário + JSON legível por IA**: tudo é salvo em `data/users/<id>/storybook.db` e espelhado automaticamente em `data/users/<id>/stories/<slug>.graph.json` (veja [GRAPH_FORMAT.md](GRAPH_FORMAT.md)).
- **Zero dependências externas**: roda apenas com Node.js 24.7+ (usa o módulo nativo `node:sqlite`).

## Como executar localmente

```bash
npm start
```

Depois abra **http://localhost:3000** no navegador.

Na primeira execução é criado o usuário **`admin`**, com senha provisória no arquivo `data/admin-inicial.txt`. O sistema pede a troca no primeiro acesso e apaga o arquivo. Se já existir uma base antiga em `data/storybook.db`, ela é copiada para o admin e a original fica intacta.

Esqueceu uma senha? Rode `node scripts/redefinir-senha.js <usuario>` no servidor.

> Uma história de exemplo (*O Farol de Maré Baixa*) é criada automaticamente em cada conta nova para você explorar o sistema imediatamente.

## Como publicar em ambiente Cloud

- Requer **Node.js >= 24.7**.
- Comando de inicialização: `node server.js`
- Variáveis de ambiente opcionais:
  - `PORT` (padrão `3000`)
  - `DATA_DIR` (padrão `./data`) — aponte para um volume persistente na cloud para manter contas e histórias entre deploys.
  - `APP_SECRET` (**obrigatória** com `NODE_ENV=production`, mínimo de 32 caracteres; gere com `openssl rand -base64 48`). Protege os dados das contas: guarde uma cópia, pois sem ela as contas não podem ser abertas.
  - `TRUST_PROXY=1` quando houver um proxy reverso (ex.: Nginx Proxy Manager) na frente.
  - `COOKIE_SECURE=0` só para testar em produção sem HTTPS (com `Secure` ligado, o servidor usa o cookie `__Host-sb_session` e envia HSTS).
  - `ADMIN_USERNAME` (padrão `admin`) define o nome do primeiro administrador; no compose, use `STORYBOOK_ADMIN` no `.env`.
- Limites: corpo de requisição até 4 MB; cada história até 3 milhões de caracteres; importação até 5.000 nós e 10.000 arestas; até 200 cadastros aguardando aprovação.
- Endpoint de verificação de saúde: `GET /api/health`.

## Estrutura do projeto

- `server.js` — Servidor HTTP, API REST e entrega dos arquivos estáticos.
- `lib/store.js` — Schema SQLite3, CRUD do grafo e sincronização automática com arquivos JSON.
- `lib/graph-parser.js` — Validação do JSON importado.
- `lib/user-bases.js` — Base separada de cada usuário.
- `lib/accounts.js`, `lib/crypto.js` — Contas, sessões e criptografia.
- `public/auth.js` — Login, cadastro e administração de usuários.
- `docs/ARQUITETURA.md` — Contrato da API e decisões de segurança.
- `public/index.html` — Estrutura da aplicação.
- `public/styles.css` — Visual editorial de página de livro e tipografia serifada.
- `public/graph.js` — Motor interativo de grafo em HTML5 Canvas.
- `public/app.js` — Lógica da interface, modais, cronologia e importação/exportação JSON.
- `GRAPH_FORMAT.md` — Especificação do formato JSON para IAs e softwares externos.
