/**
 * db.js — Camada de banco de dados SQLite3 e sincronização em grafo JSON.
 *
 * Usa o módulo nativo `node:sqlite` (disponível no Node.js 22.5+ / 24+),
 * sem necessidade de compilar dependências externas.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORIES_JSON_DIR = path.join(DATA_DIR, 'stories');
const DB_PATH = path.join(DATA_DIR, 'storybook.db');

fs.mkdirSync(STORIES_JSON_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

// ---------------------------------------------------------------------------
// Schema do Grafo em SQLite3
// ---------------------------------------------------------------------------
db.exec(`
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
`);

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------
function nowIso() {
  return new Date().toISOString();
}

function slugify(text, fallback = 'item') {
  const clean = String(text || '')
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

function ensureUniqueNodeKey(storyId, type, desiredKeyOrName, excludeId = null) {
  const raw = String(desiredKeyOrName || '').trim();
  const base = raw && /^[a-z0-9][a-z0-9_-]*$/.test(raw)
    ? raw
    : `${TYPE_PREFIX[type] || 'node'}-${slugify(raw, 'item')}`;

  let candidate = base;
  let counter = 2;
  while (true) {
    const row = excludeId
      ? db.prepare('SELECT id FROM nodes WHERE story_id = ? AND key = ? AND id != ?').get(storyId, candidate, excludeId)
      : db.prepare('SELECT id FROM nodes WHERE story_id = ? AND key = ?').get(storyId, candidate);
    if (!row) return candidate;
    candidate = `${base}-${counter++}`;
  }
}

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
      json_file: `data/stories/${s.slug}.graph.json`,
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
    json_file: `data/stories/${story.slug}.graph.json`,
    file_updated_at: fileUpdatedAt,
  };
}

function createStory(data) {
  const title = String(data.title || '').trim();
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
      String(data.subtitle || '').trim(),
      String(data.author || '').trim(),
      String(data.genre || '').trim(),
      String(data.synopsis || '').trim(),
      ts,
      ts
    );

  const storyId = Number(result.lastInsertRowid);
  writeStoryJsonFile(storyId);
  return getStoryFull(storyId);
}

function updateStory(storyId, data) {
  const existing = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
  if (!existing) return null;

  const title = data.title !== undefined ? String(data.title).trim() : existing.title;
  if (!title) throw new Error('O título da história é obrigatório.');

  const ts = nowIso();
  db.prepare(`
    UPDATE stories
    SET title = ?, subtitle = ?, author = ?, genre = ?, synopsis = ?, updated_at = ?
    WHERE id = ?
  `).run(
    title,
    data.subtitle !== undefined ? String(data.subtitle).trim() : existing.subtitle,
    data.author !== undefined ? String(data.author).trim() : existing.author,
    data.genre !== undefined ? String(data.genre).trim() : existing.genre,
    data.synopsis !== undefined ? String(data.synopsis).trim() : existing.synopsis,
    ts,
    storyId
  );

  writeStoryJsonFile(storyId);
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
  const row = db
    .prepare("SELECT MAX(chrono_order) AS max_order FROM nodes WHERE story_id = ? AND type = 'event'")
    .get(storyId);
  return row && row.max_order !== null ? Number(row.max_order) + 1 : 1;
}

function createNode(storyId, data, { skipFileSync = false } = {}) {
  const story = db.prepare('SELECT id FROM stories WHERE id = ?').get(storyId);
  if (!story) throw new Error('História não encontrada.');

  const type = String(data.type || '').trim();
  if (!['event', 'character', 'location'].includes(type)) {
    throw new Error('Tipo inválido. Use "event", "character" ou "location".');
  }

  const name = String(data.name || '').trim();
  if (!name) throw new Error('O nome/título é obrigatório.');

  const key = ensureUniqueNodeKey(
    storyId,
    type,
    data.key || `${TYPE_PREFIX[type] || 'node'}-${slugify(name)}`
  );
  const chronoOrder =
    type === 'event'
      ? data.chrono_order !== undefined && data.chrono_order !== '' && data.chrono_order !== null
        ? Number(data.chrono_order)
        : getNextEventOrder(storyId)
      : 0;

  const ts = nowIso();
  const metadataJson = JSON.stringify(parseMetadata(data.metadata));

  const result = db
    .prepare(`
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
      String(data.summary || '').trim(),
      String(data.details || '').trim(),
      Number.isFinite(chronoOrder) ? chronoOrder : 0,
      String(data.chrono_label || '').trim(),
      metadataJson,
      ts,
      ts
    );

  if (!skipFileSync) {
    touchStory(storyId);
    writeStoryJsonFile(storyId);
  }

  return formatNode(db.prepare('SELECT * FROM nodes WHERE id = ?').get(Number(result.lastInsertRowid)));
}

function updateNode(nodeId, data, { skipFileSync = false } = {}) {
  const existing = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
  if (!existing) return null;

  const type = data.type !== undefined ? String(data.type).trim() : existing.type;
  if (!['event', 'character', 'location'].includes(type)) {
    throw new Error('Tipo inválido.');
  }

  const name = data.name !== undefined ? String(data.name).trim() : existing.name;
  if (!name) throw new Error('O nome/título é obrigatório.');

  const key =
    data.key !== undefined && String(data.key).trim()
      ? ensureUniqueNodeKey(existing.story_id, type, data.key, nodeId)
      : existing.key;

  const chronoOrder =
    data.chrono_order !== undefined && data.chrono_order !== '' && data.chrono_order !== null
      ? Number(data.chrono_order)
      : existing.chrono_order;

  const metadataJson =
    data.metadata !== undefined
      ? JSON.stringify(parseMetadata(data.metadata))
      : existing.metadata_json;

  db.prepare(`
    UPDATE nodes
    SET key = ?, type = ?, name = ?, summary = ?, details = ?,
        chrono_order = ?, chrono_label = ?, metadata_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    key,
    type,
    name,
    data.summary !== undefined ? String(data.summary).trim() : existing.summary,
    data.details !== undefined ? String(data.details).trim() : existing.details,
    Number.isFinite(chronoOrder) ? chronoOrder : 0,
    data.chrono_label !== undefined ? String(data.chrono_label).trim() : existing.chrono_label,
    metadataJson,
    nowIso(),
    nodeId
  );

  if (!skipFileSync) {
    touchStory(existing.story_id);
    writeStoryJsonFile(existing.story_id);
  }

  return formatNode(db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId));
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
      stmt.run(index + 1, ts, Number(id), storyId);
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
  const sourceId = Number(data.source_node_id);
  const targetId = Number(data.target_node_id);
  const relation = String(data.relation || '').trim();

  if (!sourceId || !targetId) {
    throw new Error('Selecione os dois elementos que serão conectados.');
  }
  if (sourceId === targetId) {
    throw new Error('Um elemento não pode ser conectado a ele mesmo.');
  }
  if (!relation) {
    throw new Error('Informe o tipo de relação (ex.: participou_de, ocorreu_em, conhece).');
  }

  const src = db.prepare('SELECT id, key FROM nodes WHERE id = ? AND story_id = ?').get(sourceId, storyId);
  const tgt = db.prepare('SELECT id, key FROM nodes WHERE id = ? AND story_id = ?').get(targetId, storyId);
  if (!src || !tgt) {
    throw new Error('Os elementos selecionados não pertencem a esta história.');
  }

  const ts = nowIso();
  const result = db
    .prepare(`
      INSERT INTO edges (story_id, source_node_id, target_node_id, relation, description, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(storyId, sourceId, targetId, relation, String(data.description || '').trim(), ts);

  if (!skipFileSync) {
    touchStory(storyId);
    writeStoryJsonFile(storyId);
  }

  return {
    id: Number(result.lastInsertRowid),
    story_id: storyId,
    source_node_id: sourceId,
    target_node_id: targetId,
    source_key: src.key,
    target_key: tgt.key,
    relation,
    description: String(data.description || '').trim(),
    created_at: ts,
  };
}

function updateEdge(edgeId, data) {
  const existing = db.prepare('SELECT * FROM edges WHERE id = ?').get(edgeId);
  if (!existing) return null;

  const relation = data.relation !== undefined ? String(data.relation).trim() : existing.relation;
  if (!relation) throw new Error('Informe o tipo de relação.');

  const description =
    data.description !== undefined ? String(data.description).trim() : existing.description;

  db.prepare('UPDATE edges SET relation = ?, description = ? WHERE id = ?').run(
    relation,
    description,
    edgeId
  );

  touchStory(existing.story_id);
  writeStoryJsonFile(existing.story_id);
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

  const incomingNodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  const incomingEdges = Array.isArray(payload.edges) ? payload.edges : [];

  const stats = {
    nodesAdded: 0,
    nodesUpdated: 0,
    edgesAdded: 0,
    edgesSkipped: 0,
  };

  db.exec('BEGIN');
  try {
    if (mode === 'replace') {
      db.prepare('DELETE FROM edges WHERE story_id = ?').run(storyId);
      db.prepare('DELETE FROM nodes WHERE story_id = ?').run(storyId);
    }

    // Atualiza metadados da história se fornecidos no modo replace
    if (mode === 'replace' && payload.story && typeof payload.story === 'object') {
      const s = payload.story;
      db.prepare(`
        UPDATE stories
        SET title = ?, subtitle = ?, author = ?, genre = ?, synopsis = ?, updated_at = ?
        WHERE id = ?
      `).run(
        String(s.title || story.title).trim(),
        s.subtitle !== undefined ? String(s.subtitle).trim() : story.subtitle,
        s.author !== undefined ? String(s.author).trim() : story.author,
        s.genre !== undefined ? String(s.genre).trim() : story.genre,
        s.synopsis !== undefined ? String(s.synopsis).trim() : story.synopsis,
        nowIso(),
        storyId
      );
    }

    // Mapeia key -> id existente
    const existingRows = db
      .prepare('SELECT id, key FROM nodes WHERE story_id = ?')
      .all(storyId);
    const idByKey = new Map(existingRows.map((r) => [r.key, r.id]));

    for (const rawNode of incomingNodes) {
      if (!rawNode || !rawNode.name || !['event', 'character', 'location'].includes(rawNode.type)) {
        continue;
      }
      const desiredKey = rawNode.key ? String(rawNode.key).trim() : null;
      const existingId = desiredKey ? idByKey.get(desiredKey) : null;

      if (existingId) {
        updateNode(existingId, rawNode, { skipFileSync: true });
        stats.nodesUpdated++;
      } else {
        const created = createNode(storyId, rawNode, { skipFileSync: true });
        idByKey.set(created.key, created.id);
        stats.nodesAdded++;
      }
    }

    // Evita arestas duplicadas idênticas (source, target, relation)
    const edgeExistsStmt = db.prepare(`
      SELECT id FROM edges
      WHERE story_id = ? AND source_node_id = ? AND target_node_id = ? AND relation = ?
    `);

    for (const rawEdge of incomingEdges) {
      if (!rawEdge || !rawEdge.relation) {
        stats.edgesSkipped++;
        continue;
      }
      const srcId = idByKey.get(String(rawEdge.source || '').trim());
      const tgtId = idByKey.get(String(rawEdge.target || '').trim());
      const relation = String(rawEdge.relation).trim();

      if (!srcId || !tgtId || srcId === tgtId) {
        stats.edgesSkipped++;
        continue;
      }

      const duplicate = edgeExistsStmt.get(storyId, srcId, tgtId, relation);
      if (duplicate) {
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
      stats.edgesAdded++;
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  touchStory(storyId);
  writeStoryJsonFile(storyId);

  return { stats, story: getStoryFull(storyId) };
}

function syncStoryFromFile(storyId) {
  const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(storyId);
  if (!story) throw new Error('História não encontrada.');

  const filePath = storyJsonPath(story.slug);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Arquivo não encontrado: data/stories/${story.slug}.graph.json`);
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
  const created = createStory(payload.story);
  return importGraphIntoStory(created.story.id, payload, 'merge');
}

// ---------------------------------------------------------------------------
// Seed inicial (uma história de exemplo elegante para demonstrar o sistema)
// ---------------------------------------------------------------------------
function seedExampleIfEmpty() {
  const count = db.prepare('SELECT COUNT(*) AS total FROM stories').get().total;
  if (count > 0) return;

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

  createStoryFromGraphJson(exampleGraph);
}

seedExampleIfEmpty();

module.exports = {
  DB_PATH,
  STORIES_JSON_DIR,
  listStories,
  getStoryFull,
  createStory,
  updateStory,
  deleteStory,
  createNode,
  updateNode,
  deleteNode,
  reorderEvents,
  createEdge,
  updateEdge,
  deleteEdge,
  buildGraphDocument,
  importGraphIntoStory,
  syncStoryFromFile,
  createStoryFromGraphJson,
};
