/**
 * graph-parser.js — Validação do formato `storybook-graph/v1`.
 *
 * Problemas estruturais lançam GraphParseError; problemas em um item isolado
 * apenas descartam o item e geram um aviso.
 */

const FORMAT = 'storybook-graph/v1';
const MAX_NODES = 5000;
const MAX_EDGES = 10000;
const NODE_TYPES = ['event', 'character', 'location'];
const STORY_FIELDS = ['slug', 'title', 'subtitle', 'author', 'genre', 'synopsis'];
const NODE_FIELDS = ['key', 'type', 'name', 'summary', 'details', 'chrono_order', 'chrono_label', 'metadata'];

class GraphParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GraphParseError';
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Objetos como {"toString": 1} não se convertem em texto/número: é erro do
// cliente (400), não falha interna.
function coerce(convert, value) {
  try {
    return convert(value);
  } catch {
    throw new GraphParseError('Valor inválido: um campo de texto ou número recebeu um objeto.');
  }
}
const toText = (value) => coerce(String, value);
const toNumber = (value) => coerce(Number, value);

// Copia só os campos presentes: o que está ausente continua `undefined`
// (na atualização, significa manter o valor atual).
function pick(source, fields) {
  const out = {};
  for (const field of fields) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}

// Posição do primeiro erro de sintaxe (o JSON.parse nem sempre a informa).
function errorOffset(text) {
  const token = /\s*(?:([{}[\],:])|("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null))/y;
  const stack = [];
  let expect = 'value';
  let pos = 0;
  for (;;) {
    token.lastIndex = pos;
    const match = token.exec(text);
    if (!match) break;
    const [, punct, string] = match;
    const top = stack[stack.length - 1];
    const closes = (punct === '}' && top === '{') || (punct === ']' && top === '[');

    if ((expect === 'value' || expect === 'first-value') && (punct === '{' || punct === '[')) {
      stack.push(punct);
      expect = punct === '{' ? 'first-key' : 'first-value';
    } else if ((expect === 'value' || expect === 'first-value') && !punct) {
      expect = 'next';
    } else if ((expect === 'key' || expect === 'first-key') && string) {
      expect = 'colon';
    } else if (expect === 'colon' && punct === ':') {
      expect = 'value';
    } else if (expect === 'next' && punct === ',' && top) {
      expect = top === '{' ? 'key' : 'value';
    } else if (closes && (expect === 'next' || expect === 'first-key' || expect === 'first-value')) {
      stack.pop();
      expect = 'next';
    } else {
      break;
    }
    pos = token.lastIndex;
  }
  return pos + /^\s*/.exec(text.slice(pos))[0].length;
}

function parseText(input) {
  const text = input.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch {
    const before = text.slice(0, errorOffset(text)).split('\n');
    throw new GraphParseError(
      `JSON inválido na linha ${before.length}, coluna ${before[before.length - 1].length + 1}.`
    );
  }
}

function parseList(data, field, max) {
  const list = data[field] ?? [];
  if (!Array.isArray(list)) throw new GraphParseError(`"${field}" precisa ser uma lista.`);
  if (list.length > max) {
    throw new GraphParseError(`"${field}" excede o limite de ${max} itens.`);
  }
  return list;
}

function parseGraph(input) {
  const data = typeof input === 'string' ? parseText(input) : input;
  if (!isObject(data)) throw new GraphParseError('A raiz do JSON precisa ser um objeto.');
  if (data.format != null && data.format !== FORMAT) {
    throw new GraphParseError(`Formato não suportado. Use "${FORMAT}".`);
  }
  if (data.story != null && !isObject(data.story)) {
    throw new GraphParseError('"story" precisa ser um objeto.');
  }

  const rawNodes = parseList(data, 'nodes', MAX_NODES);
  const rawEdges = parseList(data, 'edges', MAX_EDGES);
  const warnings = [];
  const nodes = [];
  const edges = [];
  const keys = new Set();

  rawNodes.forEach((node, i) => {
    const warn = (message) => warnings.push({ path: `nodes[${i}]`, message });

    if (!isObject(node) || !node.name || !toText(node.name).trim()) {
      return warn('Elemento ignorado: sem nome.');
    }
    if (!NODE_TYPES.includes(node.type)) {
      return warn('Elemento ignorado: tipo inválido (use "event", "character" ou "location").');
    }
    const key = node.key ? toText(node.key).trim() : '';
    if (key) {
      if (keys.has(key)) warn(`Chave repetida no arquivo: "${key}".`);
      keys.add(key);
    }
    nodes.push(pick(node, NODE_FIELDS));
  });

  rawEdges.forEach((edge, i) => {
    const path = `edges[${i}]`;
    const warn = (message) => warnings.push({ path, message });

    const relation = isObject(edge) && edge.relation ? toText(edge.relation).trim() : '';
    if (!relation) return warn('Ligação ignorada: sem relação.');

    const source = toText(edge.source || '').trim();
    const target = toText(edge.target || '').trim();
    if (!source || !target) return warn('Ligação ignorada: origem ou destino ausente.');
    if (source === target) {
      return warn('Ligação ignorada: um elemento não pode ser conectado a ele mesmo.');
    }

    const parsed = { source, target, relation, description: edge.description || '' };
    // posição no arquivo, para os avisos do store (não faz parte dos dados)
    Object.defineProperty(parsed, 'path', { value: path });
    edges.push(parsed);
  });

  return {
    story: data.story ? pick(data.story, STORY_FIELDS) : null,
    nodes,
    edges,
    warnings,
  };
}

module.exports = { parseGraph, GraphParseError, toText, toNumber };
