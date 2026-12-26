/**
 * store.js — Camada de banco de dados SQLite3 e sincronização em grafo JSON.
 *
 * `openStore` devolve uma instância independente, presa a uma única base.
 * Usa o módulo nativo `node:sqlite`, sem dependências externas.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseGraph, toText, toNumber } = require('./graph-parser');

const MAX_WARNINGS = 200;

// Cada gravação recarrega a história inteira: o teto protege a memória do servidor.
// Fica abaixo do limite de 4 MB do corpo, para que ela sempre possa ser reimportada.
const MAX_STORY_CHARS = 3_000_000;
const MAX_STORY_HEADER_CHARS = 100_000;

// ---------------------------------------------------------------------------
// Schema do Grafo em SQLite3
// ---------------------------------------------------------------------------
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS stories (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    slug        TEXT NOT NULL UNIQUE,
    title       TEXT NOT NULL,
    subtitle    TEXT DEFAULT '',
    author      TEXT DEFAULT '',
    genre       TEXT DEFAULT '',
    synopsis    TEXT DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS nodes (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    story_id      INTEGER NOT NULL,
    key           TEXT NOT NULL,
    type          TEXT NOT NULL CHECK (type IN ('event', 'character', 'location')),
    name          TEXT NOT NULL,
    summary       TEXT DEFAULT '',
    details       TEXT DEFAULT '',
    chrono_order  REAL DEFAULT 0,
    chrono_label  TEXT DEFAULT '',
    metadata_json TEXT DEFAULT '{}',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    UNIQUE(story_id, key),
    FOREIGN KEY (story_id) REFERENCES stories(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS edges (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    story_id       INTEGER NOT NULL,
    source_node_id INTEGER NOT NULL,
    target_node_id INTEGER NOT NULL,
    relation       TEXT NOT NULL,
    description    TEXT DEFAULT '',
    created_at     TEXT NOT NULL,
    FOREIGN KEY (story_id) REFERENCES stories(id) ON DELETE CASCADE,
    FOREIGN KEY (source_node_id) REFERENCES nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (target_node_id) REFERENCES nodes(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_nodes_story_type ON nodes(story_id, type);
  CREATE INDEX IF NOT EXISTS idx_nodes_story_chrono ON nodes(story_id, chrono_order);
  CREATE INDEX IF NOT EXISTS idx_edges_story ON edges(story_id);
  CREATE INDEX IF NOT EXISTS idx_nodes_story_type_chrono ON nodes(story_id, type, chrono_order);
  CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_node_id);
  CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_node_id);
`;

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------
function nowIso() {
  return new Date().toISOString();
}

function slugify(text, fallback = 'item') {
  const clean = toText(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return clean || fallback;
}

const TYPE_PREFIX = {
  event: 'event',
  character: 'char',
  location: 'loc',
};

function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function formatNode(row) {
  if (!row) return null;
  return {
    id: row.id,
    story_id: row.story_id,
    key: row.key,
    type: row.type,
    name: row.name,
    summary: row.summary || '',
    details: row.details || '',
    chrono_order: row.chrono_order ?? 0,
    chrono_label: row.chrono_label || '',
    metadata: parseMetadata(row.metadata_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Seed inicial (uma história de exemplo elegante para demonstrar o sistema)
// ---------------------------------------------------------------------------
const exampleGraph = {
  story: {
    slug: 'o-farol-de-mare-baixa',
    title: 'O Farol de Maré Baixa',
    subtitle: 'Crônica de uma carta encontrada sob a areia',
    author: 'Exemplo Inicial',
    genre: 'Mistério Literário',
    synopsis:
      'Em uma vila costeira envolta por névoa persistente, uma cartógrafa reencontra o diário perdido do antigo faroleiro e descobre que as luzes do farol sinalizavam mais do que recifes.',
  },
  nodes: [
    {
      key: 'char-clara',
      type: 'character',
      name: 'Clara Mendonça',
      summary: 'Cartógrafa naval de temperamento observador e metódico.',
      details:
        'Chega à Vila de Salmoura para atualizar as cartas náuticas da costa norte, mas acaba se envolvendo no desaparecimento de seu avô.',
    },
    {
      key: 'char-tomas',
      type: 'character',
      name: 'Tomás Braga',
      summary: 'Antigo faroleiro que desapareceu durante o inverno de 1989.',
      details:
        'Deixou anotações codificadas em margens de mapas antigos, descrevendo embarcações que não constavam em nenhum registro do porto.',
    },
    {
      key: 'char-helena',
      type: 'character',
      name: 'Helena Duarte',
      summary: 'Bibliotecária da vila e guardiã das atas portuárias.',
      details:
        'Conhece todas as famílias locais e guarda a chave do arquivo subterrâneo da capitania.',
    },
    {
      key: 'loc-farol',
      type: 'location',
      name: 'Farol de Maré Baixa',
      summary: 'Torre de pedra erguida sobre o promontório de basalto.',
      details:
        'Sua escada em espiral leva a uma sala de lentes antigas cujo mecanismo foi alterado antes do desaparecimento de Tomás.',
    },
    {
      key: 'loc-biblioteca',
      type: 'location',
      name: 'Arquivo da Capitania',
      summary: 'Antigo sobrado com cheiro de sal, couro e papel úmido.',
      details:
        'Abriga mapas costeiros de três séculos, diários de bordo e registros de tempestades.',
    },
    {
      key: 'loc-enseada',
      type: 'location',
      name: 'Enseada do Eco',
      summary: 'Pequena baía acessível apenas durante a maré baixa.',
      details:
        'Esconde os restos de um cais submerso e uma gruta onde o eco das ondas parece repetir vozes.',
    },
    {
      key: 'evt-desaparecimento',
      type: 'event',
      name: 'O apagão da lanterna',
      summary: 'Na noite de tempestade, o farol parou de girar pela primeira vez em quarenta anos.',
      details:
        'Pela manhã, o caderno de ocorrências estava aberto na mesa, mas Tomás Braga havia partido sem levar seu casaco.',
      chrono_order: 1,
      chrono_label: 'Inverno de 1989',
    },
    {
      key: 'evt-chegada',
      type: 'event',
      name: 'A chegada de Clara à vila',
      summary: 'Clara desembarca com uma maleta de compassos e uma carta sem remetente.',
      details:
        'O papel da carta trazia apenas uma coordenada rasurada apontando para a Enseada do Eco.',
      chrono_order: 2,
      chrono_label: '14 de Outubro, Ano Atual',
    },
    {
      key: 'evt-descoberta-mapa',
      type: 'event',
      name: 'A folha oculta no atlas',
      summary: 'Clara e Helena encontram um mapa costeiro dobrado dentro da encadernação de 1988.',
      details:
        'O mapa revela uma rota segura através dos recifes durante a lua nova.',
      chrono_order: 3,
      chrono_label: '16 de Outubro, Ano Atual',
    },
    {
      key: 'evt-sinal-enseada',
      type: 'event',
      name: 'As três batidas na maré baixa',
      summary: 'Durante a madrugada, Clara observa um lampião acender no interior do farol abandonado.',
      details:
        'Seguindo o reflexo pela praia, ela desce até a Enseada do Eco e encontra a caixa de lata lacrada.',
      chrono_order: 4,
      chrono_label: '19 de Outubro, Ano Atual',
    },
  ],
  edges: [
    {
      source: 'char-tomas',
      target: 'evt-desaparecimento',
      relation: 'protagonizou',
      description: 'Sumiu na mesma noite em que a luz se apagou.',
    },
    {
      source: 'evt-desaparecimento',
      target: 'loc-farol',
      relation: 'ocorreu_em',
      description: 'A lente foi encontrada travada voltada para o oeste.',
    },
    {
      source: 'char-clara',
      target: 'evt-chegada',
      relation: 'participou_de',
      description: 'Inicia sua pesquisa costeira na vila.',
    },
    {
      source: 'char-clara',
      target: 'char-tomas',
      relation: 'neta_de',
      description: 'Clara guarda poucas memórias do avô.',
    },
    {
      source: 'char-clara',
      target: 'char-helena',
      relation: 'aliada_de',
      description: 'Helena libera acesso aos documentos raros.',
    },
    {
      source: 'char-clara',
      target: 'evt-descoberta-mapa',
      relation: 'participou_de',
      description: 'Identifica a caligrafia do avô na margem.',
    },
    {
      source: 'char-helena',
      target: 'evt-descoberta-mapa',
      relation: 'participou_de',
      description: 'Reconhece o selo antigo usado no atlas.',
    },
    {
      source: 'evt-descoberta-mapa',
      target: 'loc-biblioteca',
      relation: 'ocorreu_em',
      description: 'Achado na estante reservada do subsolo.',
    },
    {
      source: 'evt-descoberta-mapa',
      target: 'evt-sinal-enseada',
      relation: 'levou_a',
      description: 'A rota do mapa aponta diretamente para a enseada.',
    },
    {
      source: 'evt-sinal-enseada',
      target: 'loc-enseada',
      relation: 'ocorreu_em',
      description: 'A maré recua revelando o antigo cais de pedra.',
    },
    {
      source: 'evt-sinal-enseada',
      target: 'loc-farol',
      relation: 'conectado_a',
      description: 'O sinal do lampião parte da galeria superior do farol.',
    },
    {
      source: 'char-clara',
      target: 'evt-sinal-enseada',
      relation: 'testemunhou',
      description: 'Decide descer a trilha de pedra sozinha.',
    },
  ],
};

function openStore({ dir, fileLabel = 'data/stories', seedIfNew = false }) {
  const STORIES_JSON_DIR = path.join(dir, 'stories');
  const DB_PATH = path.join(dir, 'storybook.db');

  fs.mkdirSync(STORIES_JSON_DIR, { recursive: true });
  const isNew = !fs.existsSync(DB_PATH);

  const db = new DatabaseSync(DB_PATH);

  let savepoint = 0;
  function transaction(fn) {
    const name = `sp_${++savepoint}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    } finally {
      savepoint--;
    }
  }

  // Comandos reaproveitados nos caminhos repetidos da importação
  const statements = new Map();
  function prepare(sql) {
    let statement = statements.get(sql);
    if (!statement) statements.set(sql, (statement = db.prepare(sql)));
    return statement;
  }

  function ensureUniqueStorySlug(title, excludeId = null) {
    const base = slugify(title, 'historia');
    let candidate = base;
    let counter = 2;
    while (true) {
      const row = excludeId
        ? db.prepare('SELECT id FROM stories WHERE slug = ? AND id != ?').get(candidate, excludeId)
        : db.prepare('SELECT id FROM stories WHERE slug = ?').get(candidate);
      if (!row) return candidate;
      candidate = `${base}-${counter++}`;
    }
  }

  // `index` (só na importação) guarda em memória as keys da história e, por
  // base, um sufixo abaixo do qual todos já estão ocupados.
  function ensureUniqueNodeKey(storyId, type, desiredKeyOrName, { excludeId = null, ownKey = null, index } = {}) {
    const raw = toText(desiredKeyOrName || '').trim();
    const base = raw && /^[a-z0-9][a-z0-9_-]*$/.test(raw)
      ? raw
      : `${TYPE_PREFIX[type] || 'node'}-${slugify(raw, 'item')}`;

    const isTaken = (candidate) => {
      if (index) return candidate !== ownKey && index.taken.has(candidate);
      return Boolean(
        excludeId
          ? prepare('SELECT id FROM nodes WHERE story_id = ? AND key = ? AND id != ?').get(storyId, candidate, excludeId)
          : prepare('SELECT id FROM nodes WHERE story_id = ? AND key = ?').get(storyId, candidate)
      );
    };

    if (!isTaken(base)) return base;
    const hinted = index && ownKey === null;
    let counter = (hinted && index.nextSuffix.get(base)) || 2;
    while (isTaken(`${base}-${counter}`)) counter++;
    if (hinted) index.nextSuffix.set(base, counter);
    return `${base}-${counter}`;
  }

  function storyJsonPath(slug) {
    return path.join(STORIES_JSON_DIR, `${slug}.graph.json`);
  }

  // ---------------------------------------------------------------------------
  // Exportação & Sincronização do Arquivo JSON (legível por IA e softwares)
  // ---------------------------------------------------------------------------
  function buildGraphDocument(storyId) {
    const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
    if (!story) return null;

    const nodes = db
      .prepare('SELECT * FROM nodes WHERE story_id = ? ORDER BY type, chrono_order ASC, id ASC')
      .all(storyId)
      .map(formatNode);

    const keyById = new Map(nodes.map((n) => [n.id, n.key]));

    const edges = db
      .prepare('SELECT * FROM edges WHERE story_id = ? ORDER BY id ASC')
      .all(storyId)
      .map((e) => ({
        source: keyById.get(e.source_node_id),
        target: keyById.get(e.target_node_id),
        relation: e.relation,
        description: e.description || '',
      }))
      .filter((e) => e.source && e.target);

    return {
      format: 'storybook-graph/v1',
      _instructions:
        'Formato legível por humanos e IA. Adicione novos nós em "nodes" (type: "event" | "character" | "location") com uma "key" única e conecte-os em "edges" usando "source" e "target" iguais às keys. Acontecimentos são ordenados por "chrono_order".',
      exported_at: nowIso(),
      story: {
        slug: story.slug,
        title: story.title,
        subtitle: story.subtitle || '',
        author: story.author || '',
        genre: story.genre || '',
        synopsis: story.synopsis || '',
      },
      nodes: nodes.map((n) => ({
        key: n.key,
        type: n.type,
        name: n.name,
        summary: n.summary,
        details: n.details,
        ...(n.type === 'event'
          ? {
              chrono_order: n.chrono_order,
              chrono_label: n.chrono_label,
            }
          : {}),
        ...(Object.keys(n.metadata).length ? { metadata: n.metadata } : {}),
      })),
      edges,
    };
  }

  function writeStoryJsonFile(storyId) {
    const doc = buildGraphDocument(storyId);
    if (!doc) return null;
    const filePath = storyJsonPath(doc.story.slug);
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    return filePath;
  }

  // Chamar dentro da transação que fez a história crescer: o erro desfaz a mudança
  function assertStorySize(storyId) {
    const header = prepare(`
      SELECT length(title) + length(subtitle) + length(author) + length(genre) + length(synopsis) AS n
      FROM stories WHERE id = ?
    `).get(storyId).n;
    if (header > MAX_STORY_HEADER_CHARS) {
      throw new Error('Os dados da história (título, sinopse etc.) passam de 100 mil caracteres.');
    }
    const nodes = prepare(`
      SELECT COALESCE(SUM(length(key) + length(name) + length(summary) + length(details)
        + length(chrono_label) + length(metadata_json)), 0) AS n
      FROM nodes WHERE story_id = ?
    `).get(storyId).n;
    const edges = prepare(
      'SELECT COALESCE(SUM(length(relation) + length(description)), 0) AS n FROM edges WHERE story_id = ?'
    ).get(storyId).n;
    if (header + nodes + edges > MAX_STORY_CHARS) {
      throw new Error('A história passou do limite de 3 milhões de caracteres. Divida-a em mais de uma história.');
    }
  }

  function saveGrownStory(storyId) {
    assertStorySize(storyId);
    writeStoryJsonFile(storyId);
  }

  function removeStoryJsonFile(slug) {
    const filePath = storyJsonPath(slug);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  // ---------------------------------------------------------------------------
  // CRUD: Histórias
  // ---------------------------------------------------------------------------
  function listStories() {
    const stories = db
      .prepare('SELECT * FROM stories ORDER BY updated_at DESC, id DESC')
      .all();

    const countNodesStmt = db.prepare(`
      SELECT
        SUM(CASE WHEN type = 'event' THEN 1 ELSE 0 END) AS events_count,
        SUM(CASE WHEN type = 'character' THEN 1 ELSE 0 END) AS characters_count,
        SUM(CASE WHEN type = 'location' THEN 1 ELSE 0 END) AS locations_count
      FROM nodes WHERE story_id = ?
    `);
    const countEdgesStmt = db.prepare('SELECT COUNT(*) AS edges_count FROM edges WHERE story_id = ?');

    return stories.map((s) => {
      const nc = countNodesStmt.get(s.id) || {};
      const ec = countEdgesStmt.get(s.id) || {};
      return {
        ...s,
        counts: {
          events: nc.events_count || 0,
          characters: nc.characters_count || 0,
          locations: nc.locations_count || 0,
          edges: ec.edges_count || 0,
        },
        json_file: `${fileLabel}/${s.slug}.graph.json`,
      };
    });
  }

  function getStoryFull(storyId) {
    const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
    if (!story) return null;

    const nodes = db
      .prepare('SELECT * FROM nodes WHERE story_id = ? ORDER BY chrono_order ASC, id ASC')
      .all(storyId)
      .map(formatNode);

    const keyById = new Map(nodes.map((n) => [n.id, n.key]));

    const edges = db
      .prepare('SELECT * FROM edges WHERE story_id = ? ORDER BY id ASC')
      .all(storyId)
      .map((e) => ({
        id: e.id,
        story_id: e.story_id,
        source_node_id: e.source_node_id,
        target_node_id: e.target_node_id,
        source_key: keyById.get(e.source_node_id) || '',
        target_key: keyById.get(e.target_node_id) || '',
        relation: e.relation,
        description: e.description || '',
        created_at: e.created_at,
      }));

    const filePath = storyJsonPath(story.slug);
    let fileUpdatedAt = null;
    if (fs.existsSync(filePath)) {
      fileUpdatedAt = fs.statSync(filePath).mtime.toISOString();
    }

    return {
      story,
      nodes,
      edges,
      json_file: `${fileLabel}/${story.slug}.graph.json`,
      file_updated_at: fileUpdatedAt,
    };
  }

  function insertStory(data) {
    const title = toText(data.title || '').trim();
    if (!title) throw new Error('O título da história é obrigatório.');

    const slug = ensureUniqueStorySlug(data.slug || title);
    const ts = nowIso();

    const result = db
      .prepare(`
        INSERT INTO stories (slug, title, subtitle, author, genre, synopsis, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        slug,
        title,
        toText(data.subtitle || '').trim(),
        toText(data.author || '').trim(),
        toText(data.genre || '').trim(),
        toText(data.synopsis || '').trim(),
        ts,
        ts
      );

    return Number(result.lastInsertRowid);
  }

  function createStory(data) {
    const storyId = insertStory(data);
    saveGrownStory(storyId);
    return getStoryFull(storyId);
  }

  function updateStory(storyId, data) {
    const existing = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
    if (!existing) return null;

    const title = data.title !== undefined ? toText(data.title).trim() : existing.title;
    if (!title) throw new Error('O título da história é obrigatório.');

    const ts = nowIso();
    db.prepare(`
      UPDATE stories
      SET title = ?, subtitle = ?, author = ?, genre = ?, synopsis = ?, updated_at = ?
      WHERE id = ?
    `).run(
      title,
      data.subtitle !== undefined ? toText(data.subtitle).trim() : existing.subtitle,
      data.author !== undefined ? toText(data.author).trim() : existing.author,
      data.genre !== undefined ? toText(data.genre).trim() : existing.genre,
      data.synopsis !== undefined ? toText(data.synopsis).trim() : existing.synopsis,
      ts,
      storyId
    );

    saveGrownStory(storyId);
    return getStoryFull(storyId);
  }

  function deleteStory(storyId) {
    const existing = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
    if (!existing) return false;
    db.prepare('DELETE FROM stories WHERE id = ?').run(storyId);
    removeStoryJsonFile(existing.slug);
    return true;
  }

  function touchStory(storyId) {
    db.prepare('UPDATE stories SET updated_at = ? WHERE id = ?').run(nowIso(), storyId);
  }

  // ---------------------------------------------------------------------------
  // CRUD: Nós (Acontecimentos, Personagens, Locais)
  // ---------------------------------------------------------------------------
  function getNextEventOrder(storyId) {
    const row = prepare("SELECT MAX(chrono_order) AS max_order FROM nodes WHERE story_id = ? AND type = 'event'")
      .get(storyId);
    return row && row.max_order !== null ? Number(row.max_order) + 1 : 1;
  }

  function createNode(storyId, data, { skipFileSync = false, index } = {}) {
    const story = prepare('SELECT id FROM stories WHERE id = ?').get(storyId);
    if (!story) throw new Error('História não encontrada.');

    const type = toText(data.type || '').trim();
    if (!['event', 'character', 'location'].includes(type)) {
      throw new Error('Tipo inválido. Use "event", "character" ou "location".');
    }

    const name = toText(data.name || '').trim();
    if (!name) throw new Error('O nome/título é obrigatório.');

    const key = ensureUniqueNodeKey(
      storyId,
      type,
      data.key || `${TYPE_PREFIX[type] || 'node'}-${slugify(name)}`,
      { index }
    );
    const chronoOrder =
      type === 'event'
        ? data.chrono_order !== undefined && data.chrono_order !== '' && data.chrono_order !== null
          ? toNumber(data.chrono_order)
          : getNextEventOrder(storyId)
        : 0;

    const ts = nowIso();
    const metadataJson = JSON.stringify(parseMetadata(data.metadata));

    const result = prepare(`
        INSERT INTO nodes (
          story_id, key, type, name, summary, details,
          chrono_order, chrono_label, metadata_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        storyId,
        key,
        type,
        name,
        toText(data.summary || '').trim(),
        toText(data.details || '').trim(),
        Number.isFinite(chronoOrder) ? chronoOrder : 0,
        toText(data.chrono_label || '').trim(),
        metadataJson,
        ts,
        ts
      );
    index?.taken.add(key);

    if (!skipFileSync) {
      touchStory(storyId);
      saveGrownStory(storyId);
    }

    return formatNode(prepare('SELECT * FROM nodes WHERE id = ?').get(Number(result.lastInsertRowid)));
  }

  function updateNode(nodeId, data, { skipFileSync = false, index } = {}) {
    const existing = prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
    if (!existing) return null;

    const type = data.type !== undefined ? toText(data.type).trim() : existing.type;
    if (!['event', 'character', 'location'].includes(type)) {
      throw new Error('Tipo inválido.');
    }

    const name = data.name !== undefined ? toText(data.name).trim() : existing.name;
    if (!name) throw new Error('O nome/título é obrigatório.');

    const key =
      data.key !== undefined && toText(data.key).trim()
        ? ensureUniqueNodeKey(existing.story_id, type, data.key, { excludeId: nodeId, ownKey: existing.key, index })
        : existing.key;

    const chronoOrder =
      data.chrono_order !== undefined && data.chrono_order !== '' && data.chrono_order !== null
        ? toNumber(data.chrono_order)
        : existing.chrono_order;

    const metadataJson =
      data.metadata !== undefined
        ? JSON.stringify(parseMetadata(data.metadata))
        : existing.metadata_json;

    prepare(`
      UPDATE nodes
      SET key = ?, type = ?, name = ?, summary = ?, details = ?,
          chrono_order = ?, chrono_label = ?, metadata_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      key,
      type,
      name,
      data.summary !== undefined ? toText(data.summary).trim() : existing.summary,
      data.details !== undefined ? toText(data.details).trim() : existing.details,
      Number.isFinite(chronoOrder) ? chronoOrder : 0,
      data.chrono_label !== undefined ? toText(data.chrono_label).trim() : existing.chrono_label,
      metadataJson,
      nowIso(),
      nodeId
    );
    if (index && key !== existing.key) {
      // Só ocorre com keys antigas fora do padrão: libera a anterior
      index.taken.delete(existing.key);
      index.taken.add(key);
      index.nextSuffix.clear();
    }

    if (!skipFileSync) {
      touchStory(existing.story_id);
      saveGrownStory(existing.story_id);
    }

    return formatNode(prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId));
  }

  function deleteNode(nodeId) {
    const existing = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
    if (!existing) return false;
    db.prepare('DELETE FROM nodes WHERE id = ?').run(nodeId);
    touchStory(existing.story_id);
    writeStoryJsonFile(existing.story_id);
    return true;
  }

  function reorderEvents(storyId, orderedIds) {
    if (!Array.isArray(orderedIds)) {
      throw new Error('orderedIds deve ser uma lista de IDs.');
    }
    const stmt = db.prepare(
      "UPDATE nodes SET chrono_order = ?, updated_at = ? WHERE id = ? AND story_id = ? AND type = 'event'"
    );
    const ts = nowIso();
    db.exec('BEGIN');
    try {
      orderedIds.forEach((id, index) => {
        stmt.run(index + 1, ts, toNumber(id), storyId);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    touchStory(storyId);
    writeStoryJsonFile(storyId);
    return true;
  }

  // ---------------------------------------------------------------------------
  // CRUD: Arestas (Conexões do Grafo)
  // ---------------------------------------------------------------------------
  function createEdge(storyId, data, { skipFileSync = false } = {}) {
    const sourceId = toNumber(data.source_node_id);
    const targetId = toNumber(data.target_node_id);
    const relation = toText(data.relation || '').trim();

    if (!sourceId || !targetId) {
      throw new Error('Selecione os dois elementos que serão conectados.');
    }
    if (sourceId === targetId) {
      throw new Error('Um elemento não pode ser conectado a ele mesmo.');
    }
    if (!relation) {
      throw new Error('Informe o tipo de relação (ex.: participou_de, ocorreu_em, conhece).');
    }

    const src = prepare('SELECT id, key FROM nodes WHERE id = ? AND story_id = ?').get(sourceId, storyId);
    const tgt = prepare('SELECT id, key FROM nodes WHERE id = ? AND story_id = ?').get(targetId, storyId);
    if (!src || !tgt) {
      throw new Error('Os elementos selecionados não pertencem a esta história.');
    }

    const ts = nowIso();
    const description = toText(data.description || '').trim();
    const result = prepare(`
        INSERT INTO edges (story_id, source_node_id, target_node_id, relation, description, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(storyId, sourceId, targetId, relation, description, ts);

    if (!skipFileSync) {
      touchStory(storyId);
      saveGrownStory(storyId);
    }

    return {
      id: Number(result.lastInsertRowid),
      story_id: storyId,
      source_node_id: sourceId,
      target_node_id: targetId,
      source_key: src.key,
      target_key: tgt.key,
      relation,
      description,
      created_at: ts,
    };
  }

  function updateEdge(edgeId, data) {
    const existing = db.prepare('SELECT * FROM edges WHERE id = ?').get(edgeId);
    if (!existing) return null;

    const relation = data.relation !== undefined ? toText(data.relation).trim() : existing.relation;
    if (!relation) throw new Error('Informe o tipo de relação.');

    const description =
      data.description !== undefined ? toText(data.description).trim() : existing.description;

    db.prepare('UPDATE edges SET relation = ?, description = ? WHERE id = ?').run(
      relation,
      description,
      edgeId
    );

    touchStory(existing.story_id);
    saveGrownStory(existing.story_id);
    return db.prepare('SELECT * FROM edges WHERE id = ?').get(edgeId);
  }

  function deleteEdge(edgeId) {
    const existing = db.prepare('SELECT * FROM edges WHERE id = ?').get(edgeId);
    if (!existing) return false;
    db.prepare('DELETE FROM edges WHERE id = ?').run(edgeId);
    touchStory(existing.story_id);
    writeStoryJsonFile(existing.story_id);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Importação de Grafo JSON (Merge ou Replace)
  // ---------------------------------------------------------------------------
  function importGraphIntoStory(storyId, payload, mode = 'merge') {
    const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
    if (!story) throw new Error('História não encontrada.');

    if (!payload || typeof payload !== 'object') {
      throw new Error('JSON inválido.');
    }

    if (mode === 'replace' && !Array.isArray(payload.nodes)) {
      throw new Error('Para substituir a história, o JSON precisa conter a lista "nodes".');
    }

    const parsed = parseGraph(payload);
    const stats = transaction(() => applyGraph(story, parsed, payload, mode));
    writeStoryJsonFile(storyId);

    return { stats, story: getStoryFull(storyId) };
  }

  // Grava no banco um grafo já validado; deve rodar dentro de uma transação.
  function applyGraph(story, parsed, payload, mode) {
    const storyId = story.id;
    const warnings = [...parsed.warnings];
    const rawEdgesCount = Array.isArray(payload.edges) ? payload.edges.length : 0;

    const stats = {
      nodesAdded: 0,
      nodesUpdated: 0,
      edgesAdded: 0,
      // inclui as arestas já descartadas pelo parser
      edgesSkipped: rawEdgesCount - parsed.edges.length,
      warnings,
    };

    if (mode === 'replace') {
      db.prepare('DELETE FROM edges WHERE story_id = ?').run(storyId);
      db.prepare('DELETE FROM nodes WHERE story_id = ?').run(storyId);
    }

    // Atualiza metadados da história se fornecidos no modo replace
    if (mode === 'replace' && parsed.story) {
      const s = parsed.story;
      db.prepare(`
        UPDATE stories
        SET title = ?, subtitle = ?, author = ?, genre = ?, synopsis = ?, updated_at = ?
        WHERE id = ?
      `).run(
        toText(s.title || story.title).trim(),
        s.subtitle !== undefined ? toText(s.subtitle).trim() : story.subtitle,
        s.author !== undefined ? toText(s.author).trim() : story.author,
        s.genre !== undefined ? toText(s.genre).trim() : story.genre,
        s.synopsis !== undefined ? toText(s.synopsis).trim() : story.synopsis,
        nowIso(),
        storyId
      );
    }

    // Mapeia key -> id existente
    const existingRows = db
      .prepare('SELECT id, key FROM nodes WHERE story_id = ?')
      .all(storyId);
    const idByKey = new Map(existingRows.map((r) => [r.key, r.id]));
    const index = { taken: new Set(idByKey.keys()), nextSuffix: new Map() };

    for (const rawNode of parsed.nodes) {
      const desiredKey = rawNode.key ? toText(rawNode.key).trim() : null;
      const existingId = desiredKey ? idByKey.get(desiredKey) : null;

      if (existingId) {
        updateNode(existingId, rawNode, { skipFileSync: true, index });
        stats.nodesUpdated++;
      } else {
        const created = createNode(storyId, rawNode, { skipFileSync: true, index });
        idByKey.set(created.key, created.id);
        stats.nodesAdded++;
      }
    }

    // Evita arestas duplicadas idênticas (source, target, relation)
    // toWellFormed: o SQLite grava surrogates soltos como U+FFFD e os compara assim
    const edgeId = (source, target, relation) => `${source} ${target} ${relation.toWellFormed()}`;
    const knownEdges = new Set(
      db
        .prepare('SELECT source_node_id, target_node_id, relation FROM edges WHERE story_id = ?')
        .all(storyId)
        .map((e) => edgeId(e.source_node_id, e.target_node_id, e.relation))
    );

    for (const rawEdge of parsed.edges) {
      const srcId = idByKey.get(rawEdge.source);
      const tgtId = idByKey.get(rawEdge.target);
      const relation = rawEdge.relation;

      if (!srcId || !tgtId || srcId === tgtId) {
        const missing = [!srcId && rawEdge.source, !tgtId && rawEdge.target].filter(Boolean);
        warnings.push({
          path: rawEdge.path,
          message: missing.length
            ? `Ligação ignorada: chave não encontrada (${missing.join(', ')}).`
            : 'Ligação ignorada: um elemento não pode ser conectado a ele mesmo.',
        });
        stats.edgesSkipped++;
        continue;
      }

      const duplicate = edgeId(srcId, tgtId, relation);
      if (knownEdges.has(duplicate)) {
        stats.edgesSkipped++;
        continue;
      }

      createEdge(
        storyId,
        {
          source_node_id: srcId,
          target_node_id: tgtId,
          relation,
          description: rawEdge.description || '',
        },
        { skipFileSync: true }
      );
      knownEdges.add(duplicate);
      stats.edgesAdded++;
    }

    if (warnings.length > MAX_WARNINGS) {
      const omitted = warnings.length - MAX_WARNINGS;
      warnings.length = MAX_WARNINGS;
      warnings.push({ path: 'avisos', message: `Mais ${omitted} avisos omitidos.` });
    }

    assertStorySize(storyId);
    touchStory(storyId);
    return stats;
  }

  function syncStoryFromFile(storyId) {
    const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
    if (!story) throw new Error('História não encontrada.');

    const filePath = storyJsonPath(story.slug);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Arquivo não encontrado: ${fileLabel}/${story.slug}.graph.json`);
    }

    const rawText = fs.readFileSync(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Erro ao ler JSON do arquivo: ${err.message}`);
    }

    return importGraphIntoStory(storyId, parsed, 'merge');
  }

  function createStoryFromGraphJson(payload) {
    if (!payload || typeof payload !== 'object' || !payload.story || !payload.story.title) {
      throw new Error('O JSON precisa conter o objeto "story" com pelo menos "title".');
    }
    const parsed = parseGraph(payload);

    // Tudo ou nada: história e grafo na mesma transação; o espelho só é escrito depois.
    const { storyId, stats } = transaction(() => {
      const id = insertStory(payload.story);
      const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
      return { storyId: id, stats: applyGraph(story, parsed, payload, 'merge') };
    });
    writeStoryJsonFile(storyId);

    return { stats, story: getStoryFull(storyId) };
  }

  // Regrava os espelhos JSON de todas as histórias (usado na adoção da base antiga).
  function rewriteJsonFiles() {
    for (const { id } of db.prepare('SELECT id FROM stories').all()) writeStoryJsonFile(id);
  }

  function close() {
    if (db.isOpen) db.close();
  }

  function seedExampleIfEmpty() {
    const count = db.prepare('SELECT COUNT(*) AS total FROM stories').get().total;
    if (count > 0) return;
    createStoryFromGraphJson(exampleGraph);
  }

  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(SCHEMA);
    if (seedIfNew && isNew) seedExampleIfEmpty();
  } catch (err) {
    close();
    throw err;
  }

  const atomic = (fn) => (...args) => transaction(() => fn(...args));

  return {
    DB_PATH,
    STORIES_JSON_DIR,
    listStories,
    getStoryFull,
    createStory: atomic(createStory),
    updateStory: atomic(updateStory),
    deleteStory,
    createNode: atomic(createNode),
    updateNode: atomic(updateNode),
    deleteNode,
    reorderEvents,
    createEdge: atomic(createEdge),
    updateEdge: atomic(updateEdge),
    deleteEdge,
    buildGraphDocument,
    importGraphIntoStory,
    syncStoryFromFile,
    createStoryFromGraphJson,
    rewriteJsonFiles,
    close,
  };
}

module.exports = { openStore };
