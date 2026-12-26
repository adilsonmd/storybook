/**
 * app.js — Interface principal do StoryBook (vanilla JS, simples e legível).
 */

const state = {
  view: 'library', // 'library' | 'story'
  stories: [],
  current: null, // { story, nodes, edges, json_file, file_updated_at }
  tab: 'timeline', // 'timeline' | 'graph' | 'catalog' | 'sync'
  selectedNodeId: null,
  catalogQuery: '',
  graphInstance: null,
};

const TYPE_LABEL = {
  event: 'Acontecimento',
  character: 'Personagem',
  location: 'Local',
};

const RELATION_SUGGESTIONS = [
  'participou_de',
  'ocorreu_em',
  'protagonizou',
  'testemunhou',
  'precede',
  'levou_a',
  'causou',
  'conhece',
  'aliado_de',
  'inimigo_de',
  'familiar_de',
  'localizado_em',
  'conectado_a',
  'possui',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(message, isError = false) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(url, options = {}) {
  const epoch = auth.epoch;
  // Se a sessão mudou durante o pedido, a promessa nunca resolve: nada antigo é redesenhado.
  const stale = () => new Promise(() => {});
  let res;
  let data;
  try {
    res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    data = await res.json().catch(() => ({}));
  } catch (err) {
    if (epoch !== auth.epoch) return stale();
    throw err;
  }
  if (epoch !== auth.epoch) return stale();
  if (!res.ok) {
    const error = new Error(data.error || `Erro HTTP ${res.status}`);
    error.code = data.code;
    error.status = res.status;
    error.retryAfter = res.headers.get('Retry-After');
    if (handleAuthError(error)) return stale();
    throw error;
  }
  return data;
}

function destroyGraph() {
  if (state.graphInstance) {
    state.graphInstance.destroy();
    state.graphInstance = null;
  }
}

function nodeById(id) {
  return state.current?.nodes.find((n) => n.id === id) || null;
}

function getConnectionsForNode(nodeId) {
  if (!state.current) return [];
  const list = [];
  for (const e of state.current.edges) {
    if (e.source_node_id === nodeId) {
      const other = nodeById(e.target_node_id);
      if (other) list.push({ edge: e, other, direction: 'out' });
    } else if (e.target_node_id === nodeId) {
      const other = nodeById(e.source_node_id);
      if (other) list.push({ edge: e, other, direction: 'in' });
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
const modalOverlay = document.getElementById('modal-overlay');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');

function openModal(title, htmlContent) {
  modalTitle.textContent = title;
  modalBody.innerHTML = htmlContent;
  modalOverlay.classList.remove('hidden');
}

function closeModal() {
  modalOverlay.classList.add('hidden');
  modalBody.innerHTML = '';
}

document.getElementById('modal-close').addEventListener('click', closeModal);
modalOverlay.addEventListener('click', (ev) => {
  if (ev.target === modalOverlay) closeModal();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !modalOverlay.classList.contains('hidden')) closeModal();
});

// ---------------------------------------------------------------------------
// Carregamento de dados
// ---------------------------------------------------------------------------
async function loadLibrary() {
  let data;
  try {
    data = await api('/api/stories');
  } catch (err) {
    // Sem isto, o botão de voltar parece "morto" quando o servidor está fora do ar.
    toast('Não foi possível falar com o servidor. Verifique se ele está rodando.', true);
    return;
  }
  destroyGraph();
  state.view = 'library';
  state.current = null;
  state.stories = data.stories || [];
  render();
}

async function openStory(storyId, preserveTab = false) {
  destroyGraph();
  const data = await api(`/api/stories/${storyId}`);
  state.current = data;
  state.view = 'story';
  if (!preserveTab) {
    state.tab = 'timeline';
    state.selectedNodeId = null;
  } else if (state.selectedNodeId && !nodeById(state.selectedNodeId)) {
    state.selectedNodeId = null;
  }
  render();
}

async function refreshCurrentStory() {
  if (!state.current) return;
  const data = await api(`/api/stories/${state.current.story.id}`);
  state.current = data;
  render();
}

// ---------------------------------------------------------------------------
// Renderização principal
// ---------------------------------------------------------------------------
function render() {
  const root = document.getElementById('app-root');
  const headerActions = document.getElementById('header-actions');

  if (state.view === 'library') {
    headerActions.innerHTML = `
      <button class="btn" id="hdr-import-json">Importar JSON</button>
      <button class="btn btn-primary" id="hdr-new-story">+ Nova História</button>
    `;
    document.getElementById('hdr-new-story').onclick = () => openStoryModal();
    document.getElementById('hdr-import-json').onclick = () => openImportNewStoryModal();
    renderLibrary(root);
    return;
  }

  headerActions.innerHTML = `
    <button class="btn btn-ghost" id="hdr-library">← Biblioteca</button>
    <button class="btn btn-primary" id="hdr-new-story">+ Nova História</button>
  `;
  document.getElementById('hdr-library').onclick = () => loadLibrary();
  document.getElementById('hdr-new-story').onclick = () => openStoryModal();
  renderStoryView(root);
}

// ---------------------------------------------------------------------------
// Vista: Biblioteca
// ---------------------------------------------------------------------------
function renderLibrary(root) {
  if (state.stories.length === 0) {
    root.innerHTML = `
      <section class="section-intro">
        <h1>Biblioteca de Crônicas</h1>
        <p>Registre histórias, organize acontecimentos em ordem cronológica e conecte personagens e locais em grafo.</p>
      </section>
      <div class="empty-state">
        <div class="orn">❦</div>
        <h3>Nenhuma história registrada ainda</h3>
        <p>Comece criando sua primeira obra ou importando um arquivo JSON de grafo gerado por uma IA ou outro software.</p>
        <button class="btn btn-primary" id="empty-new-story">+ Registrar primeira história</button>
      </div>
    `;
    document.getElementById('empty-new-story').onclick = () => openStoryModal();
    return;
  }

  root.innerHTML = `
    <section class="section-intro">
      <h1>Biblioteca de Crônicas</h1>
      <p>Selecione um volume para explorar sua linha do tempo, seu grafo de conexões e seu arquivo JSON.</p>
    </section>
    <div class="library-grid">
      ${state.stories
        .map(
          (s) => `
        <article class="story-card" data-open-story="${s.id}">
          <div class="story-card-genre">${esc(s.genre || 'Obra Literária')}</div>
          <h2>${esc(s.title)}</h2>
          ${s.subtitle ? `<div class="story-card-subtitle">${esc(s.subtitle)}</div>` : ''}
          <p class="story-card-synopsis">${esc(s.synopsis || 'Sem sinopse registrada.')}</p>
          <div class="story-card-stats">
            <span class="stat-pill">${s.counts.events} acontec.</span>
            <span class="stat-pill">${s.counts.characters} person.</span>
            <span class="stat-pill">${s.counts.locations} locais</span>
            <span class="stat-pill">${s.counts.edges} conexões</span>
          </div>
          <div class="story-card-footer">
            <span>${esc(s.author || 'Autor não informado')}</span>
            <span>Abrir volume →</span>
          </div>
        </article>`
        )
        .join('')}
    </div>
  `;

  root.querySelectorAll('[data-open-story]').forEach((card) => {
    card.addEventListener('click', () => openStory(Number(card.dataset.openStory)));
  });
}

// ---------------------------------------------------------------------------
// Vista: História
// ---------------------------------------------------------------------------
function renderStoryView(root) {
  const { story, nodes, edges } = state.current;
  const eventsCount = nodes.filter((n) => n.type === 'event').length;
  const charsCount = nodes.filter((n) => n.type === 'character').length;
  const locsCount = nodes.filter((n) => n.type === 'location').length;

  root.innerHTML = `
    <div class="story-back-row">
      <button class="btn btn-sm btn-ghost" id="btn-back-lib">← Todas as histórias</button>
      <div style="display:flex; gap:8px;">
        <button class="btn btn-sm" id="btn-edit-story">Editar obra</button>
        <button class="btn btn-sm btn-danger" id="btn-delete-story">Excluir</button>
      </div>
    </div>

    <header class="story-hero">
      <div class="story-kicker">
        ${esc(story.genre || 'Crônica')}${story.author ? ` · ${esc(story.author)}` : ''}
      </div>
      <h1>${esc(story.title)}</h1>
      ${story.subtitle ? `<div class="story-epigraph">“${esc(story.subtitle)}”</div>` : ''}
      ${story.synopsis ? `<p class="story-synopsis">${esc(story.synopsis)}</p>` : ''}
    </header>

    <div class="quick-add-bar">
      <button class="btn btn-event" id="qa-event">+ Acontecimento</button>
      <button class="btn btn-character" id="qa-char">+ Personagem</button>
      <button class="btn btn-location" id="qa-loc">+ Local</button>
      <button class="btn" id="qa-edge">⇄ Nova Conexão</button>
    </div>

    <div class="tabs-bar" role="tablist">
      <button class="tab-btn ${state.tab === 'timeline' ? 'active' : ''}" data-tab="timeline">
        Cronologia (${eventsCount})
      </button>
      <button class="tab-btn ${state.tab === 'graph' ? 'active' : ''}" data-tab="graph">
        Grafo (${nodes.length} · ${edges.length})
      </button>
      <button class="tab-btn ${state.tab === 'catalog' ? 'active' : ''}" data-tab="catalog">
        Catálogo (${charsCount + locsCount + eventsCount})
      </button>
      <button class="tab-btn ${state.tab === 'sync' ? 'active' : ''}" data-tab="sync">
        Arquivo JSON / IA
      </button>
    </div>

    <div id="tab-content"></div>
  `;

  document.getElementById('btn-back-lib').onclick = () => loadLibrary();
  document.getElementById('btn-edit-story').onclick = () => openStoryModal(story);
  document.getElementById('btn-delete-story').onclick = async () => {
    if (!confirm(`Deseja excluir a história "${story.title}" e todos os seus elementos?`)) return;
    try {
      await api(`/api/stories/${story.id}`, { method: 'DELETE' });
      toast('História removida.');
      loadLibrary();
    } catch (err) {
      toast(err.message, true);
    }
  };

  document.getElementById('qa-event').onclick = () => openNodeModal('event');
  document.getElementById('qa-char').onclick = () => openNodeModal('character');
  document.getElementById('qa-loc').onclick = () => openNodeModal('location');
  document.getElementById('qa-edge').onclick = () => openEdgeModal();

  root.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      destroyGraph();
      state.tab = btn.dataset.tab;
      renderStoryView(root);
    });
  });

  const tabContent = document.getElementById('tab-content');
  if (state.tab === 'timeline') renderTimelineTab(tabContent);
  else if (state.tab === 'graph') renderGraphTab(tabContent);
  else if (state.tab === 'catalog') renderCatalogTab(tabContent);
  else if (state.tab === 'sync') renderSyncTab(tabContent);
}

// ---------------------------------------------------------------------------
// Aba 1: Cronologia
// ---------------------------------------------------------------------------
function renderTimelineTab(container) {
  const events = state.current.nodes
    .filter((n) => n.type === 'event')
    .sort((a, b) => a.chrono_order - b.chrono_order || a.id - b.id);

  if (events.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="orn">✦</div>
        <h3>A linha do tempo está em branco</h3>
        <p>Adicione o primeiro acontecimento manualmente ou importe eventos pelo arquivo JSON.</p>
        <button class="btn btn-event" id="empty-add-evt">+ Adicionar acontecimento</button>
      </div>
    `;
    document.getElementById('empty-add-evt').onclick = () => openNodeModal('event');
    return;
  }

  container.innerHTML = `
    <div class="timeline">
      ${events
        .map((evt, index) => {
          const conns = getConnectionsForNode(evt.id);
          return `
            <article class="timeline-item">
              <div class="timeline-dot" aria-hidden="true"></div>
              <div class="timeline-head">
                <span class="timeline-order-badge">Capítulo / Ordem ${index + 1}</span>
                ${evt.chrono_label ? `<span class="timeline-date">${esc(evt.chrono_label)}</span>` : ''}
              </div>
              <h3 class="timeline-title" data-inspect="${evt.id}">${esc(evt.name)}</h3>
              ${evt.summary ? `<p class="timeline-summary">${esc(evt.summary)}</p>` : ''}
              <div class="timeline-meta-row">
                <div class="tag-list">
                  ${
                    conns.length
                      ? conns
                          .map(
                            (c) => `
                        <button class="entity-tag type-${c.other.type}" data-inspect="${c.other.id}" title="${esc(c.edge.relation)}">
                          ${esc(c.other.name)} · <em>${esc(c.edge.relation)}</em>
                        </button>`
                          )
                          .join('')
                      : '<span style="font-size:0.8rem;color:var(--ink-faint);font-style:italic;">Sem conexões ainda</span>'
                  }
                </div>
                <div class="timeline-controls">
                  <button class="btn btn-sm btn-ghost" data-move-up="${evt.id}" ${index === 0 ? 'disabled' : ''} title="Mover para antes">↑</button>
                  <button class="btn btn-sm btn-ghost" data-move-down="${evt.id}" ${index === events.length - 1 ? 'disabled' : ''} title="Mover para depois">↓</button>
                  <button class="btn btn-sm btn-ghost" data-connect="${evt.id}" title="Conectar">⇄</button>
                  <button class="btn btn-sm btn-ghost" data-edit="${evt.id}" title="Editar">Editar</button>
                </div>
              </div>
            </article>`;
        })
        .join('')}
    </div>
  `;

  container.querySelectorAll('[data-inspect]').forEach((el) => {
    el.addEventListener('click', () => openNodeDetailModal(Number(el.dataset.inspect)));
  });
  container.querySelectorAll('[data-edit]').forEach((el) => {
    el.addEventListener('click', () => openNodeModal(null, nodeById(Number(el.dataset.edit))));
  });
  container.querySelectorAll('[data-connect]').forEach((el) => {
    el.addEventListener('click', () => openEdgeModal(Number(el.dataset.connect)));
  });

  const moveEvent = async (eventId, delta) => {
    const ids = events.map((e) => e.id);
    const idx = ids.indexOf(eventId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    [ids[idx], ids[nextIdx]] = [ids[nextIdx], ids[idx]];
    try {
      const updated = await api(`/api/stories/${state.current.story.id}/reorder-events`, {
        method: 'POST',
        body: JSON.stringify({ orderedIds: ids }),
      });
      state.current = updated;
      renderTimelineTab(container);
      toast('Ordem cronológica atualizada.');
    } catch (err) {
      toast(err.message, true);
    }
  };

  container.querySelectorAll('[data-move-up]').forEach((btn) => {
    btn.addEventListener('click', () => moveEvent(Number(btn.dataset.moveUp), -1));
  });
  container.querySelectorAll('[data-move-down]').forEach((btn) => {
    btn.addEventListener('click', () => moveEvent(Number(btn.dataset.moveDown), 1));
  });
}

// ---------------------------------------------------------------------------
// Aba 2: Grafo Interativo
// ---------------------------------------------------------------------------
const GRAPH_PINNED_KEY = 'storybook:graph-pinned';

// Marcado por padrão: só fica desligado se o usuário desmarcar.
function isGraphPinned() {
  return localStorage.getItem(GRAPH_PINNED_KEY) !== '0';
}

function renderGraphTab(container) {
  if (state.current.nodes.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="orn">◈</div>
        <h3>Nenhum nó no grafo ainda</h3>
        <p>Adicione acontecimentos, personagens ou locais para visualizar suas conexões.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="graph-layout">
      <div class="graph-stage">
        <div class="graph-toolbar">
          <div class="graph-filters">
            <label class="filter-chip"><input type="checkbox" id="flt-event" checked /> <span class="legend-dot event"></span> Acontecimentos</label>
            <label class="filter-chip"><input type="checkbox" id="flt-char" checked /> <span class="legend-dot character"></span> Personagens</label>
            <label class="filter-chip"><input type="checkbox" id="flt-loc" checked /> <span class="legend-dot location"></span> Locais</label>
            <label class="filter-chip"><input type="checkbox" id="flt-labels" checked /> Rótulos</label>
            <label class="filter-chip" title="Marcado: cada nó fica onde você o deixar. Desmarcado: o grafo se ajusta sozinho."><input type="checkbox" id="flt-pinned" ${isGraphPinned() ? 'checked' : ''} /> Fixar posições</label>
          </div>
          <button class="btn btn-sm" id="btn-reset-graph">Recentralizar</button>
        </div>
        <canvas id="graph-canvas"></canvas>
        <div class="graph-hint">Arraste nós · Clique para inspecionar · Scroll para zoom</div>
      </div>

      <aside class="inspector-panel" id="graph-inspector"></aside>
    </div>
  `;

  const renderInspector = (node) => {
    const panel = document.getElementById('graph-inspector');
    if (!panel) return;
    if (!node) {
      panel.innerHTML = `
        <div style="color:var(--ink-muted); font-style:italic; text-align:center; padding-top:46px;">
          <div style="font-size:1.5rem; color:var(--rule-strong); margin-bottom:6px;">✦</div>
          Clique em qualquer nó do grafo para ver detalhes, editar ou gerenciar suas conexões.
        </div>
      `;
      return;
    }

    const conns = getConnectionsForNode(node.id);
    panel.innerHTML = `
      <span class="entity-tag type-${node.type}">${TYPE_LABEL[node.type]}</span>
      <h3>${esc(node.name)}</h3>
      <div class="inspector-key">key: ${esc(node.key)}</div>
      ${
        node.type === 'event' && node.chrono_label
          ? `<div style="font-size:0.84rem; font-style:italic; color:var(--ink-muted); margin-bottom:8px;">${esc(node.chrono_label)} (ordem ${node.chrono_order})</div>`
          : ''
      }
      <p style="font-size:0.9rem; margin:0 0 12px;">${esc(node.summary || 'Sem resumo.')}</p>
      <div style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px;">
        <button class="btn btn-sm" id="ins-detail">Abrir ficha</button>
        <button class="btn btn-sm" id="ins-edit">Editar</button>
        <button class="btn btn-sm" id="ins-connect">⇄ Conectar</button>
      </div>
      <div style="font-size:0.78rem; text-transform:uppercase; letter-spacing:0.08em; color:var(--ink-faint);">
        Conexões (${conns.length})
      </div>
      <ul class="inspector-edge-list">
        ${
          conns.length
            ? conns
                .map(
                  (c) => `
              <li>
                <div>
                  <span style="color:var(--ink-faint);">${c.direction === 'out' ? '→' : '←'}</span>
                  <em>${esc(c.edge.relation)}</em><br />
                  <button class="btn-ghost btn-sm" style="padding:0; text-align:left; font-weight:600;" data-jump="${c.other.id}">
                    ${esc(c.other.name)}
                  </button>
                </div>
                <button class="icon-btn" data-del-edge="${c.edge.id}" title="Remover conexão">✕</button>
              </li>`
                )
                .join('')
            : '<li style="color:var(--ink-faint); font-style:italic;">Nenhuma conexão registrada.</li>'
        }
      </ul>
    `;

    document.getElementById('ins-detail').onclick = () => openNodeDetailModal(node.id);
    document.getElementById('ins-edit').onclick = () => openNodeModal(null, node);
    document.getElementById('ins-connect').onclick = () => openEdgeModal(node.id);

    panel.querySelectorAll('[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = nodeById(Number(btn.dataset.jump));
        if (!target) return;
        state.selectedNodeId = target.id;
        state.graphInstance?.setSelected(target.id);
        renderInspector(target);
      });
    });

    panel.querySelectorAll('[data-del-edge]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/edges/${Number(btn.dataset.delEdge)}`, { method: 'DELETE' });
          toast('Conexão removida.');
          await refreshCurrentStory();
        } catch (err) {
          toast(err.message, true);
        }
      });
    });
  };

  const canvas = document.getElementById('graph-canvas');
  destroyGraph();
  const graph = new window.StoryGraphView(canvas, {
    storageKey: graphStorageKey(state.current.story.id),
    pinned: isGraphPinned(),
    onSelectNode: (node) => {
      state.selectedNodeId = node ? node.id : null;
      renderInspector(node);
    },
  });
  state.graphInstance = graph;
  graph.setData(state.current.nodes, state.current.edges, state.selectedNodeId);

  renderInspector(state.selectedNodeId ? nodeById(state.selectedNodeId) : null);

  const updateFilters = () => {
    graph.setFilters({
      event: document.getElementById('flt-event').checked,
      character: document.getElementById('flt-char').checked,
      location: document.getElementById('flt-loc').checked,
    });
    graph.setShowEdgeLabels(document.getElementById('flt-labels').checked);
  };

  ['flt-event', 'flt-char', 'flt-loc', 'flt-labels'].forEach((id) => {
    document.getElementById(id).addEventListener('change', updateFilters);
  });
  document.getElementById('flt-pinned').addEventListener('change', (ev) => {
    localStorage.setItem(GRAPH_PINNED_KEY, ev.target.checked ? '1' : '0');
    graph.setPinned(ev.target.checked);
  });
  document.getElementById('btn-reset-graph').addEventListener('click', () => graph.resetView());
}

// ---------------------------------------------------------------------------
// Aba 3: Catálogo
// ---------------------------------------------------------------------------
function renderCatalogTab(container) {
  const q = state.catalogQuery.trim().toLowerCase();
  const match = (n) =>
    !q ||
    n.name.toLowerCase().includes(q) ||
    n.summary.toLowerCase().includes(q) ||
    n.key.toLowerCase().includes(q);

  const groups = [
    { type: 'character', title: 'Personagens', dot: 'character' },
    { type: 'location', title: 'Locais', dot: 'location' },
    { type: 'event', title: 'Acontecimentos', dot: 'event' },
  ];

  container.innerHTML = `
    <div class="catalog-toolbar">
      <input
        type="search"
        id="catalog-search"
        class="search-input"
        placeholder="Filtrar por nome, resumo ou key..."
        value="${esc(state.catalogQuery)}"
      />
      <span style="font-size:0.85rem; color:var(--ink-muted); font-style:italic;">
        Clique em um verbete para ler a ficha completa e suas conexões.
      </span>
    </div>
    ${groups
      .map((g) => {
        const items = state.current.nodes.filter((n) => n.type === g.type && match(n));
        if (g.type === 'event') {
          items.sort((a, b) => a.chrono_order - b.chrono_order || a.id - b.id);
        }
        return `
          <section class="catalog-section">
            <h2><span class="legend-dot ${g.dot}"></span> ${g.title} (${items.length})</h2>
            ${
              items.length
                ? `<div class="catalog-grid">
                    ${items
                      .map((n) => {
                        const connCount = getConnectionsForNode(n.id).length;
                        return `
                          <article class="node-card type-${n.type}" data-inspect="${n.id}">
                            <h4>${esc(n.name)}</h4>
                            <div class="node-card-meta">
                              ${n.type === 'event' ? `Ordem ${n.chrono_order}${n.chrono_label ? ` · ${esc(n.chrono_label)}` : ''} · ` : ''}
                              ${connCount} ${connCount === 1 ? 'conexão' : 'conexões'}
                            </div>
                            <p>${esc(n.summary || 'Sem resumo registrado.')}</p>
                          </article>`;
                      })
                      .join('')}
                  </div>`
                : `<p style="color:var(--ink-faint); font-style:italic;">Nenhum item encontrado nesta seção.</p>`
            }
          </section>`;
      })
      .join('')}
  `;

  document.getElementById('catalog-search').addEventListener('input', (ev) => {
    state.catalogQuery = ev.target.value;
    const cursorPos = ev.target.selectionStart;
    renderCatalogTab(container);
    const nextInput = document.getElementById('catalog-search');
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(cursorPos, cursorPos);
    }
  });

  container.querySelectorAll('[data-inspect]').forEach((el) => {
    el.addEventListener('click', () => openNodeDetailModal(Number(el.dataset.inspect)));
  });
}

// ---------------------------------------------------------------------------
// Aba 4: Arquivo JSON / Sincronização Externa (IA & Softwares)
// ---------------------------------------------------------------------------
async function renderSyncTab(container) {
  const { story, json_file, file_updated_at } = state.current;
  container.innerHTML = `<p style="font-style:italic; color:var(--ink-muted);">Carregando documento JSON...</p>`;

  let docText = '';
  try {
    const doc = await api(`/api/stories/${story.id}/export`);
    docText = JSON.stringify(doc, null, 2);
  } catch (err) {
    toast(err.message, true);
  }

  container.innerHTML = `
    <div class="sync-grid">
      <div class="folio-box">
        <h3>Arquivo de Grafo Sincronizado</h3>
        <p>
          Toda alteração feita aqui é salva automaticamente no banco <strong>SQLite3</strong> e
          espelhada em um arquivo JSON limpo, pronto para ser lido ou ampliado por IAs e outros softwares.
        </p>
        <div class="file-path-badge">${esc(json_file)}</div>
        ${
          file_updated_at
            ? `<div style="font-size:0.8rem; color:var(--ink-faint); margin-bottom:12px;">
                 Última sincronização em disco: ${new Date(file_updated_at).toLocaleString('pt-BR')}
               </div>`
            : ''
        }
        <div class="sync-actions" style="margin-top:0;">
          <button class="btn btn-primary" id="btn-sync-disk">↻ Sincronizar alterações do arquivo em disco</button>
          <a class="btn" href="/api/stories/${story.id}/export" download>↓ Baixar .json</a>
          <button class="btn" id="btn-copy-json">Copiar JSON</button>
        </div>
      </div>

      <div class="folio-box">
        <h3>Adicionar ou Atualizar via JSON Externo</h3>
        <p>
          Cole abaixo um JSON completo ou apenas novos acontecimentos, personagens, locais e conexões.
          Nós com a mesma <code>key</code> serão atualizados; novos nós serão adicionados.
        </p>
        <textarea class="json-textarea" id="sync-json-area" spellcheck="false">${esc(docText)}</textarea>
        <div class="sync-actions">
          <button class="btn btn-primary" id="btn-import-merge">Mesclar com a história (recomendado)</button>
          <button class="btn btn-danger" id="btn-import-replace">Substituir tudo pelo JSON</button>
          <label class="btn" style="cursor:pointer;">
            ↑ Carregar arquivo .json
            <input type="file" id="sync-file-input" accept=".json,application/json" style="display:none;" />
          </label>
        </div>
      </div>
    </div>
  `;

  document.getElementById('btn-copy-json').onclick = async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById('sync-json-area').value);
      toast('JSON copiado para a área de transferência.');
    } catch {
      toast('Não foi possível copiar automaticamente.', true);
    }
  };

  document.getElementById('btn-sync-disk').onclick = async () => {
    try {
      const res = await api(`/api/stories/${story.id}/sync-from-file`, { method: 'POST' });
      state.current = res.story;
      toast(
        `Sincronizado: +${res.stats.nodesAdded} nós, ${res.stats.nodesUpdated} atualizados, +${res.stats.edgesAdded} conexões.`
      );
      renderSyncTab(container);
    } catch (err) {
      toast(err.message, true);
    }
  };

  document.getElementById('sync-file-input').addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      document.getElementById('sync-json-area').value = String(reader.result || '');
      toast(`Arquivo "${file.name}" carregado. Clique em Mesclar ou Substituir.`);
    };
    reader.readAsText(file, 'utf8');
  });

  const runImport = async (mode) => {
    if (mode === 'replace') {
      if (!confirm('Isto substituirá todos os nós e conexões atuais pelo JSON abaixo. Continuar?')) return;
    }
    let parsed;
    try {
      parsed = JSON.parse(document.getElementById('sync-json-area').value);
    } catch (err) {
      toast(`JSON inválido: ${err.message}`, true);
      return;
    }
    try {
      const res = await api(`/api/stories/${story.id}/import`, {
        method: 'POST',
        body: JSON.stringify({ mode, graph: parsed }),
      });
      state.current = res.story;
      toast(
        `Importação concluída: +${res.stats.nodesAdded} nós, ${res.stats.nodesUpdated} atualizados, +${res.stats.edgesAdded} conexões.`
      );
      renderStoryView(document.getElementById('app-root'));
      showImportWarnings(res.stats.warnings);
    } catch (err) {
      toast(err.message, true);
    }
  };

  document.getElementById('btn-import-merge').onclick = () => runImport('merge');
  document.getElementById('btn-import-replace').onclick = () => runImport('replace');
}

// ---------------------------------------------------------------------------
// Modais: História, Nó, Detalhes do Nó, Conexão e Importar Nova História
// ---------------------------------------------------------------------------
function openStoryModal(existing = null) {
  openModal(
    existing ? 'Editar História' : 'Registrar Nova História',
    `
      <form id="story-form">
        <div class="form-group">
          <label for="st-title">Título *</label>
          <input id="st-title" required value="${esc(existing?.title || '')}" placeholder="Ex.: As Crônicas de Valência" />
        </div>
        <div class="form-group">
          <label for="st-subtitle">Subtítulo ou epígrafe</label>
          <input id="st-subtitle" value="${esc(existing?.subtitle || '')}" placeholder="Uma frase marcante ou subtítulo" />
        </div>
        <div class="form-row">
          <div class="form-group">
            <label for="st-author">Autor</label>
            <input id="st-author" value="${esc(existing?.author || '')}" placeholder="Seu nome" />
          </div>
          <div class="form-group">
            <label for="st-genre">Gênero / Período</label>
            <input id="st-genre" value="${esc(existing?.genre || '')}" placeholder="Fantasia, Mistério, Histórico..." />
          </div>
        </div>
        <div class="form-group">
          <label for="st-synopsis">Sinopse</label>
          <textarea id="st-synopsis" placeholder="Descreva brevemente o universo e o mote da história...">${esc(existing?.synopsis || '')}</textarea>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-ghost" id="st-cancel">Cancelar</button>
          <button type="submit" class="btn btn-primary">${existing ? 'Salvar alterações' : 'Criar história'}</button>
        </div>
      </form>
    `
  );

  document.getElementById('st-cancel').onclick = closeModal;
  document.getElementById('story-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const payload = {
      title: document.getElementById('st-title').value,
      subtitle: document.getElementById('st-subtitle').value,
      author: document.getElementById('st-author').value,
      genre: document.getElementById('st-genre').value,
      synopsis: document.getElementById('st-synopsis').value,
    };
    try {
      if (existing) {
        const updated = await api(`/api/stories/${existing.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        state.current = updated;
        toast('História atualizada.');
        closeModal();
        render();
      } else {
        const created = await api('/api/stories', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        toast('Nova história registrada.');
        closeModal();
        openStory(created.story.id);
      }
    } catch (err) {
      toast(err.message, true);
    }
  };
}

function openNodeModal(defaultType = 'event', existing = null) {
  const type = existing?.type || defaultType || 'event';
  openModal(
    existing ? `Editar ${TYPE_LABEL[type]}` : `Novo ${TYPE_LABEL[type]}`,
    `
      <form id="node-form">
        <div class="form-row">
          <div class="form-group">
            <label for="nd-type">Tipo</label>
            <select id="nd-type">
              <option value="event" ${type === 'event' ? 'selected' : ''}>Acontecimento</option>
              <option value="character" ${type === 'character' ? 'selected' : ''}>Personagem</option>
              <option value="location" ${type === 'location' ? 'selected' : ''}>Local</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label for="nd-name">Nome / Título *</label>
          <input id="nd-name" required value="${esc(existing?.name || '')}" placeholder="Ex.: A batalha da ponte" />
        </div>
        <div id="event-chrono-fields" class="form-row" style="${type === 'event' ? '' : 'display:none;'}">
          <div class="form-group">
            <label for="nd-order">Ordem cronológica</label>
            <input id="nd-order" type="number" step="0.1" value="${existing ? existing.chrono_order : ''}" placeholder="Automático no final" />
          </div>
          <div class="form-group">
            <label for="nd-label">Data / Época exibida</label>
            <input id="nd-label" value="${esc(existing?.chrono_label || '')}" placeholder="Ex.: Outono de 1892" />
          </div>
        </div>
        <div class="form-group">
          <label for="nd-summary">Resumo curto</label>
          <input id="nd-summary" value="${esc(existing?.summary || '')}" placeholder="Uma frase que sintetiza este elemento" />
        </div>
        <div class="form-group">
          <label for="nd-details">Notas completas / Narrativa</label>
          <textarea id="nd-details" placeholder="Detalhes, contexto, segredos, citações...">${esc(existing?.details || '')}</textarea>
        </div>
        <div class="modal-footer" style="justify-content:space-between;">
          <div>
            ${existing ? `<button type="button" class="btn btn-danger" id="nd-delete">Excluir</button>` : ''}
          </div>
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn btn-ghost" id="nd-cancel">Cancelar</button>
            <button type="submit" class="btn btn-primary">${existing ? 'Salvar' : 'Adicionar'}</button>
          </div>
        </div>
      </form>
    `
  );

  const typeSelect = document.getElementById('nd-type');
  const chronoFields = document.getElementById('event-chrono-fields');
  typeSelect.onchange = () => {
    chronoFields.style.display = typeSelect.value === 'event' ? '' : 'none';
  };

  document.getElementById('nd-cancel').onclick = closeModal;

  if (existing) {
    document.getElementById('nd-delete').onclick = async () => {
      if (!confirm(`Excluir "${existing.name}" e suas conexões?`)) return;
      try {
        await api(`/api/nodes/${existing.id}`, { method: 'DELETE' });
        toast('Elemento excluído.');
        closeModal();
        refreshCurrentStory();
      } catch (err) {
        toast(err.message, true);
      }
    };
  }

  document.getElementById('node-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const orderRaw = document.getElementById('nd-order').value;
    const payload = {
      type: typeSelect.value,
      name: document.getElementById('nd-name').value,
      summary: document.getElementById('nd-summary').value,
      details: document.getElementById('nd-details').value,
      chrono_label: document.getElementById('nd-label').value,
      chrono_order: orderRaw !== '' ? Number(orderRaw) : undefined,
    };

    try {
      if (existing) {
        await api(`/api/nodes/${existing.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        toast('Elemento atualizado.');
      } else {
        const res = await api(`/api/stories/${state.current.story.id}/nodes`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.selectedNodeId = res.node.id;
        toast(`${TYPE_LABEL[res.node.type]} adicionado.`);
      }
      closeModal();
      refreshCurrentStory();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

function openNodeDetailModal(nodeId) {
  const node = nodeById(nodeId);
  if (!node) return;
  const conns = getConnectionsForNode(node.id);

  openModal(
    node.name,
    `
      <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:10px;">
        <span class="entity-tag type-${node.type}">${TYPE_LABEL[node.type]}</span>
        <span class="inspector-key" style="margin:0;">key: ${esc(node.key)}</span>
        ${
          node.type === 'event'
            ? `<span class="timeline-date">Ordem ${node.chrono_order}${node.chrono_label ? ` · ${esc(node.chrono_label)}` : ''}</span>`
            : ''
        }
      </div>
      ${node.summary ? `<p style="font-style:italic; color:var(--ink-muted); margin-top:4px;">${esc(node.summary)}</p>` : ''}
      ${
        node.details
          ? `<p style="white-space:pre-line; border-top:1px dashed var(--rule); padding-top:12px;">${esc(node.details)}</p>`
          : ''
      }
      <div style="border-top:1px solid var(--rule); padding-top:12px; margin-top:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <strong style="font-size:0.86rem; text-transform:uppercase; letter-spacing:0.06em; color:var(--ink-muted);">
            Conexões no Grafo (${conns.length})
          </strong>
          <button class="btn btn-sm" id="dt-add-edge">⇄ Nova conexão</button>
        </div>
        <ul class="inspector-edge-list">
          ${
            conns.length
              ? conns
                  .map(
                    (c) => `
                <li>
                  <div>
                    <span style="color:var(--ink-faint);">${c.direction === 'out' ? '→' : '←'}</span>
                    <em>${esc(c.edge.relation)}</em>
                    <button class="btn-ghost btn-sm" style="padding:2px 6px; font-weight:600;" data-jump-modal="${c.other.id}">
                      ${esc(c.other.name)}
                    </button>
                    ${c.edge.description ? `<div style="font-size:0.78rem; color:var(--ink-faint);">${esc(c.edge.description)}</div>` : ''}
                  </div>
                  <button class="icon-btn" data-del-edge-modal="${c.edge.id}" title="Remover">✕</button>
                </li>`
                  )
                  .join('')
              : '<li style="color:var(--ink-faint); font-style:italic;">Nenhuma conexão ainda.</li>'
          }
        </ul>
      </div>
      <div class="modal-footer" style="justify-content:space-between;">
        <button type="button" class="btn btn-ghost" id="dt-open-graph">Ver no grafo</button>
        <div style="display:flex; gap:8px;">
          <button type="button" class="btn" id="dt-edit">Editar</button>
          <button type="button" class="btn btn-primary" id="dt-close">Fechar</button>
        </div>
      </div>
    `
  );

  document.getElementById('dt-close').onclick = closeModal;
  document.getElementById('dt-edit').onclick = () => openNodeModal(null, node);
  document.getElementById('dt-add-edge').onclick = () => openEdgeModal(node.id);
  document.getElementById('dt-open-graph').onclick = () => {
    closeModal();
    state.selectedNodeId = node.id;
    state.tab = 'graph';
    destroyGraph();
    renderStoryView(document.getElementById('app-root'));
  };

  modalBody.querySelectorAll('[data-jump-modal]').forEach((btn) => {
    btn.addEventListener('click', () => openNodeDetailModal(Number(btn.dataset.jumpModal)));
  });

  modalBody.querySelectorAll('[data-del-edge-modal]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/edges/${Number(btn.dataset.delEdgeModal)}`, { method: 'DELETE' });
        toast('Conexão removida.');
        await refreshCurrentStory();
        openNodeDetailModal(node.id);
      } catch (err) {
        toast(err.message, true);
      }
    });
  });
}

function openEdgeModal(defaultSourceId = null) {
  const nodes = state.current.nodes;
  if (nodes.length < 2) {
    toast('Adicione pelo menos dois elementos antes de criar uma conexão.', true);
    return;
  }

  const optionsHtml = (selectedId) =>
    nodes
      .map(
        (n) =>
          `<option value="${n.id}" ${n.id === selectedId ? 'selected' : ''}>[${TYPE_LABEL[n.type]}] ${esc(n.name)}</option>`
      )
      .join('');

  const defaultTarget = nodes.find((n) => n.id !== (defaultSourceId || nodes[0].id))?.id || nodes[1].id;

  openModal(
    'Nova Conexão no Grafo',
    `
      <form id="edge-form">
        <div class="form-group">
          <label for="ed-source">Origem</label>
          <select id="ed-source">${optionsHtml(defaultSourceId || nodes[0].id)}</select>
        </div>
        <div class="form-group">
          <label for="ed-relation">Tipo de relação *</label>
          <input id="ed-relation" list="relation-list" required placeholder="Ex.: participou_de, ocorreu_em, conhece..." />
          <datalist id="relation-list">
            ${RELATION_SUGGESTIONS.map((r) => `<option value="${r}"></option>`).join('')}
          </datalist>
        </div>
        <div class="form-group">
          <label for="ed-target">Destino</label>
          <select id="ed-target">${optionsHtml(defaultTarget)}</select>
        </div>
        <div style="display:flex; justify-content:flex-end; margin:-6px 0 12px;">
          <button type="button" class="btn btn-sm" id="ed-swap">⇅ Inverter origem e destino</button>
        </div>
        <div class="form-group">
          <label for="ed-desc">Descrição (opcional)</label>
          <textarea id="ed-desc" placeholder="Explique brevemente o motivo ou contexto desta ligação..."></textarea>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-ghost" id="ed-cancel">Cancelar</button>
          <button type="submit" class="btn btn-primary">Criar conexão</button>
        </div>
      </form>
    `
  );

  document.getElementById('ed-cancel').onclick = closeModal;
  document.getElementById('ed-swap').onclick = () => {
    const source = document.getElementById('ed-source');
    const target = document.getElementById('ed-target');
    [source.value, target.value] = [target.value, source.value];
  };
  document.getElementById('edge-form').onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await api(`/api/stories/${state.current.story.id}/edges`, {
        method: 'POST',
        body: JSON.stringify({
          source_node_id: Number(document.getElementById('ed-source').value),
          target_node_id: Number(document.getElementById('ed-target').value),
          relation: document.getElementById('ed-relation').value,
          description: document.getElementById('ed-desc').value,
        }),
      });
      toast('Conexão criada no grafo.');
      closeModal();
      refreshCurrentStory();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

function openImportNewStoryModal() {
  openModal(
    'Importar Nova História (JSON)',
    `
      <p style="font-size:0.9rem; color:var(--ink-muted); margin-top:0;">
        Cole ou carregue um arquivo no formato <code>storybook-graph/v1</code> contendo
        <code>story</code>, <code>nodes</code> e <code>edges</code>.
      </p>
      <div class="form-group">
        <textarea id="imp-new-text" class="json-textarea" style="min-height:220px;" placeholder='{"story": {"title": "Minha História"}, "nodes": [], "edges": []}'></textarea>
      </div>
      <div class="modal-footer" style="justify-content:space-between;">
        <label class="btn" style="cursor:pointer;">
          ↑ Escolher arquivo
          <input type="file" id="imp-new-file" accept=".json,application/json" style="display:none;" />
        </label>
        <div style="display:flex; gap:8px;">
          <button type="button" class="btn btn-ghost" id="imp-cancel">Cancelar</button>
          <button type="button" class="btn btn-primary" id="imp-submit">Importar história</button>
        </div>
      </div>
    `
  );

  document.getElementById('imp-cancel').onclick = closeModal;
  document.getElementById('imp-new-file').addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      document.getElementById('imp-new-text').value = String(reader.result || '');
    };
    reader.readAsText(file, 'utf8');
  });

  document.getElementById('imp-submit').onclick = async () => {
    let parsed;
    try {
      parsed = JSON.parse(document.getElementById('imp-new-text').value);
    } catch (err) {
      toast(`JSON inválido: ${err.message}`, true);
      return;
    }
    try {
      const res = await api('/api/stories/import-new', {
        method: 'POST',
        body: JSON.stringify({ graph: parsed }),
      });
      toast('História importada com sucesso.');
      closeModal();
      openStory(res.story.story.id);
      showImportWarnings(res.stats.warnings);
    } catch (err) {
      toast(err.message, true);
    }
  };
}

// Itens do JSON com problema: o servidor os ignorou ou ajustou.
function showImportWarnings(warnings) {
  if (!warnings?.length) return;
  const limit = 20;
  openModal(
    'Avisos da importação',
    `
      <p style="margin-top:0;">A importação foi feita, mas confira estes itens do arquivo:</p>
      <ul class="warning-list">
        ${warnings
          .slice(0, limit)
          .map((w) => `<li><code>${esc(w.path)}</code> — ${esc(w.message)}</li>`)
          .join('')}
      </ul>
      ${warnings.length > limit ? `<p style="font-style:italic; color:var(--ink-muted);">e mais ${warnings.length - limit}</p>` : ''}
      <div class="modal-footer">
        <button type="button" class="btn btn-primary" id="warn-close">Fechar</button>
      </div>
    `
  );
  document.getElementById('warn-close').onclick = closeModal;
}

// ---------------------------------------------------------------------------
// Inicialização (a sessão é verificada em auth.js, que carrega a biblioteca)
// ---------------------------------------------------------------------------
document.getElementById('btn-home').addEventListener('click', () => {
  if (canUseApp()) loadLibrary();
});
