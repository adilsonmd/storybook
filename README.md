# StoryBook — Crônicas em Grafo

Sistema web minimalista, com visual de página de livro e fonte serifada, para registrar histórias e organizar **acontecimentos** (em ordem cronológica), **personagens** e **locais** em formato de **grafo**.

## Destaques

- **Biblioteca de Histórias**: cadastre quantas histórias quiser com título, epígrafe, autor, gênero e sinopse.
- **Cronologia**: linha do tempo ordenada por `chrono_order` com reordenação rápida (↑ / ↓) e rótulos de data/época.
- **Grafo Interativo**: visualização dinâmica em HTML5 Canvas — arraste nós, dê zoom, filtre por tipo e inspecione conexões.
- **Catálogo**: índice separado de personagens, locais e acontecimentos com busca instantânea.
- **SQLite3 local + JSON legível por IA**: tudo é salvo em `data/storybook.db` e espelhado automaticamente em `data/stories/<slug>.graph.json` (veja [GRAPH_FORMAT.md](GRAPH_FORMAT.md)).
- **Zero dependências externas**: roda apenas com Node.js 22.5+ (usa o módulo nativo `node:sqlite`).

## Como executar localmente

```bash
npm start
```

Depois abra **http://localhost:3000** no navegador.

> Uma história de exemplo (*O Farol de Maré Baixa*) é criada automaticamente na primeira execução para você explorar o sistema imediatamente.

## Como publicar em ambiente Cloud

- Requer **Node.js >= 22.5.0** (recomendado Node 24 LTS).
- Comando de inicialização: `node server.js`
- Variáveis de ambiente opcionais:
  - `PORT` (padrão `3000`)
  - `DATA_DIR` (padrão `./data`) — aponte para um volume persistente na cloud para manter `storybook.db` e `stories/*.graph.json` entre deploys.
- Endpoint de verificação de saúde: `GET /api/health`.

## Estrutura do projeto

- `server.js` — Servidor HTTP, API REST e entrega dos arquivos estáticos.
- `db.js` — Schema SQLite3, CRUD do grafo e sincronização automática com arquivos JSON.
- `public/index.html` — Estrutura da aplicação.
- `public/styles.css` — Visual editorial de página de livro e tipografia serifada.
- `public/graph.js` — Motor interativo de grafo em HTML5 Canvas.
- `public/app.js` — Lógica da interface, modais, cronologia e importação/exportação JSON.
- `GRAPH_FORMAT.md` — Especificação do formato JSON para IAs e softwares externos.
