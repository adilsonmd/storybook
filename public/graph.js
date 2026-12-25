/**
 * graph.js — Visualizador interativo de grafo em HTML5 Canvas (sem dependências externas).
 * Suporta arrastar nós, clicar para selecionar, zoom com scroll e pan no fundo.
 */

(function () {
  const TYPE_STYLES = {
    event: { fill: '#8b2e2e', soft: '#f5e6e4', label: 'Acontecimento' },
    character: { fill: '#2c4d70', soft: '#e6edf3', label: 'Personagem' },
    location: { fill: '#355c45', soft: '#e6efe9', label: 'Local' },
  };

  // Posições ficam salvas no navegador, por história, indexadas pela key do nó.
  function loadPositions(storageKey) {
    try {
      return JSON.parse(localStorage.getItem(storageKey)) || {};
    } catch {
      return {};
    }
  }

  class StoryGraphView {
    constructor(canvas, { onSelectNode, storageKey, pinned = true } = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.onSelectNode = onSelectNode || (() => {});
      this.storageKey = storageKey || null;
      this.pinned = pinned;

      this.nodes = [];
      this.edges = [];
      this.nodeById = new Map();

      this.selectedNodeId = null;
      this.hoveredNodeId = null;
      this.filters = { event: true, character: true, location: true };
      this.showEdgeLabels = true;

      // Câmera (pan & zoom)
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1;

      // Interação
      this.draggingNode = null;
      this.dragStart = { sx: 0, sy: 0, dx: 0, dy: 0 };
      this.isPanning = false;
      this.panStart = { x: 0, y: 0, camX: 0, camY: 0 };
      this.pointerMoved = false;

      // Física
      this.rafId = null;
      this.energy = 1;
      this.width = 760;
      this.height = 540;

      this._bindEvents();
      this.resize();
    }

    setData(rawNodes, rawEdges, selectedNodeId = null) {
      const oldPos = new Map(this.nodes.map((n) => [n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy }]));
      this.selectedNodeId = selectedNodeId;
      const saved = this.storageKey ? loadPositions(this.storageKey) : {};
      const unplaced = new Set();

      const count = rawNodes.length || 1;
      const radius = Math.min(200, Math.max(110, count * 18));

      this.nodes = rawNodes.map((n, i) => {
        const prev = oldPos.get(n.id);
        if (prev) {
          return { ...n, x: prev.x, y: prev.y, vx: prev.vx * 0.5, vy: prev.vy * 0.5 };
        }
        const stored = saved[n.key];
        if (stored) {
          return { ...n, x: stored.x, y: stored.y, vx: 0, vy: 0 };
        }
        unplaced.add(n.id);
        const angle = (i / count) * Math.PI * 2 - Math.PI / 2;
        return {
          ...n,
          x: Math.cos(angle) * radius + (Math.random() - 0.5) * 16,
          y: Math.sin(angle) * radius + (Math.random() - 0.5) * 16,
          vx: 0,
          vy: 0,
        };
      });

      this.nodeById = new Map(this.nodes.map((n) => [n.id, n]));
      this.edges = rawEdges.filter(
        (e) => this.nodeById.has(e.source_node_id) && this.nodeById.has(e.target_node_id)
      );

      // Com posições fixas, só os nós ainda sem lugar são acomodados (sem animação).
      if (this.pinned && unplaced.size) {
        for (let i = 0; i < 300; i++) this._stepPhysics(unplaced);
        this._savePositions();
      }

      this.energy = 1;
      this.startLoop();
    }

    setPinned(pinned) {
      this.pinned = Boolean(pinned);
      if (this.pinned) {
        for (const n of this.nodes) n.vx = n.vy = 0;
        this._savePositions();
      }
      this.energy = 1;
      this.startLoop();
    }

    _savePositions() {
      if (!this.storageKey) return;
      const positions = loadPositions(this.storageKey);
      for (const n of this.nodes) {
        positions[n.key] = { x: Math.round(n.x), y: Math.round(n.y) };
      }
      try {
        localStorage.setItem(this.storageKey, JSON.stringify(positions));
      } catch {
        // Armazenamento indisponível: as posições valem só enquanto a tela estiver aberta.
      }
    }

    setFilters(filters) {
      this.filters = { ...this.filters, ...filters };
      this.render();
    }

    setShowEdgeLabels(show) {
      this.showEdgeLabels = Boolean(show);
      this.render();
    }

    setSelected(nodeId) {
      this.selectedNodeId = nodeId;
      this.render();
    }

    resetView() {
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1;
      this.energy = 0.8;
      this.startLoop();
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width === 0) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.width = rect.width;
      this.height = rect.height || 540;
      this.canvas.width = Math.round(this.width * dpr);
      this.canvas.height = Math.round(this.height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.render();
    }

    destroy() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      window.removeEventListener('resize', this._onResize);
    }

    // Conversão entre tela e mundo
    screenToWorld(sx, sy) {
      return {
        x: (sx - this.width / 2) / this.zoom - this.camX,
        y: (sy - this.height / 2) / this.zoom - this.camY,
      };
    }

    _visibleNodes() {
      return this.nodes.filter((n) => this.filters[n.type]);
    }

    _nodeRadius(node) {
      if (node.id === this.selectedNodeId) return 24;
      if (node.type === 'event') return 20;
      return 18;
    }

    _findNodeAt(wx, wy) {
      const visible = this._visibleNodes();
      for (let i = visible.length - 1; i >= 0; i--) {
        const n = visible[i];
        const r = this._nodeRadius(n) + 6;
        const dx = wx - n.x;
        const dy = wy - n.y;
        if (dx * dx + dy * dy <= r * r) return n;
      }
      return null;
    }

    // movable: se informado, apenas esses ids se deslocam (os demais ficam parados).
    _stepPhysics(movable = null) {
      const nodes = this._visibleNodes();
      if (nodes.length === 0) return;

      const repulsion = 4200;
      const springLen = 140;
      const springK = 0.032;
      const gravity = 0.018;
      const damping = 0.84;

      // Repulsão entre pares de nós
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq < 1) {
            dx = (Math.random() - 0.5) * 4;
            dy = (Math.random() - 0.5) * 4;
            distSq = 16;
          }
          const dist = Math.sqrt(distSq);
          const force = repulsion / distSq;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }

      // Atração ao longo das arestas
      for (const e of this.edges) {
        const a = this.nodeById.get(e.source_node_id);
        const b = this.nodeById.get(e.target_node_id);
        if (!a || !b || !this.filters[a.type] || !this.filters[b.type]) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const diff = (dist - springLen) * springK;
        const fx = (dx / dist) * diff;
        const fy = (dy / dist) * diff;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      // Gravidade suave para o centro e integração
      let maxSpeed = 0;
      for (const n of nodes) {
        if (n === this.draggingNode || (movable && !movable.has(n.id))) {
          n.vx = 0;
          n.vy = 0;
          continue;
        }
        n.vx -= n.x * gravity;
        n.vy -= n.y * gravity;
        n.vx *= damping;
        n.vy *= damping;

        // Limita velocidade máxima para estabilidade
        const speed = Math.sqrt(n.vx * n.vx + n.vy * n.vy);
        if (speed > 14) {
          n.vx = (n.vx / speed) * 14;
          n.vy = (n.vy / speed) * 14;
        }
        n.x += n.vx;
        n.y += n.vy;
        if (speed > maxSpeed) maxSpeed = speed;
      }

      this.energy = Math.max(maxSpeed * 0.08, this.draggingNode ? 0.5 : 0);
    }

    startLoop() {
      if (this.rafId) return;
      const tick = () => {
        if (!this.pinned) this._stepPhysics();
        this.render();
        if (!this.pinned && (this.energy > 0.015 || this.draggingNode)) {
          this.rafId = requestAnimationFrame(tick);
        } else {
          this.rafId = null;
        }
      };
      this.rafId = requestAnimationFrame(tick);
    }

    render() {
      const ctx = this.ctx;
      ctx.save();
      ctx.clearRect(0, 0, this.width, this.height);

      // Fundo sutil de papel quadriculado/pontilhado editorial
      ctx.fillStyle = '#fdf9f1';
      ctx.fillRect(0, 0, this.width, this.height);
      ctx.fillStyle = 'rgba(189, 168, 141, 0.28)';
      const gridStep = 28;
      for (let x = gridStep / 2; x < this.width; x += gridStep) {
        for (let y = gridStep / 2; y < this.height; y += gridStep) {
          ctx.fillRect(x, y, 1.3, 1.3);
        }
      }

      ctx.translate(this.width / 2, this.height / 2);
      ctx.scale(this.zoom, this.zoom);
      ctx.translate(this.camX, this.camY);

      const activeId = this.hoveredNodeId || this.selectedNodeId;
      const connectedIds = new Set();
      if (activeId) {
        connectedIds.add(activeId);
        for (const e of this.edges) {
          if (e.source_node_id === activeId) connectedIds.add(e.target_node_id);
          if (e.target_node_id === activeId) connectedIds.add(e.source_node_id);
        }
      }

      // Desenhar arestas
      for (const e of this.edges) {
        const src = this.nodeById.get(e.source_node_id);
        const tgt = this.nodeById.get(e.target_node_id);
        if (!src || !tgt || !this.filters[src.type] || !this.filters[tgt.type]) continue;

        const isHighlighted =
          !activeId || e.source_node_id === activeId || e.target_node_id === activeId;

        const dx = tgt.x - src.x;
        const dy = tgt.y - src.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / dist;
        const uy = dy / dist;

        const rSrc = this._nodeRadius(src) + 2;
        const rTgt = this._nodeRadius(tgt) + 5;
        const x1 = src.x + ux * rSrc;
        const y1 = src.y + uy * rSrc;
        const x2 = tgt.x - ux * rTgt;
        const y2 = tgt.y - uy * rTgt;

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.strokeStyle = isHighlighted ? 'rgba(108, 91, 74, 0.72)' : 'rgba(189, 168, 141, 0.25)';
        ctx.lineWidth = isHighlighted && activeId ? 1.9 : 1.2;
        ctx.stroke();

        // Ponta da seta
        const arrowLen = 7;
        const angle = Math.atan2(dy, dx);
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(
          x2 - arrowLen * Math.cos(angle - Math.PI / 6),
          y2 - arrowLen * Math.sin(angle - Math.PI / 6)
        );
        ctx.lineTo(
          x2 - arrowLen * Math.cos(angle + Math.PI / 6),
          y2 - arrowLen * Math.sin(angle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fillStyle = isHighlighted ? 'rgba(108, 91, 74, 0.78)' : 'rgba(189, 168, 141, 0.25)';
        ctx.fill();

        // Rótulo da relação
        if (this.showEdgeLabels && isHighlighted) {
          const mx = (x1 + x2) / 2;
          const my = (y1 + y2) / 2;
          ctx.font = 'italic 10.5px Lora, Georgia, serif';
          const text = e.relation;
          const tw = ctx.measureText(text).width;
          ctx.fillStyle = 'rgba(253, 249, 241, 0.9)';
          ctx.fillRect(mx - tw / 2 - 3, my - 7, tw + 6, 14);
          ctx.fillStyle = '#6c5b4a';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(text, mx, my);
        }
      }

      // Desenhar nós
      for (const n of this._visibleNodes()) {
        const style = TYPE_STYLES[n.type] || TYPE_STYLES.event;
        const r = this._nodeRadius(n);
        const dimmed = activeId && !connectedIds.has(n.id);
        const isSelected = n.id === this.selectedNodeId;

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.28 : 1;

        // Halo se selecionado
        if (isSelected) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 6, 0, Math.PI * 2);
          ctx.strokeStyle = style.fill;
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Sombra suave
        ctx.shadowColor = 'rgba(43, 33, 24, 0.16)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 2;

        // Círculo
        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fillStyle = style.fill;
        ctx.fill();

        ctx.shadowColor = 'transparent';
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#fcf8f0';
        ctx.stroke();

        // Símbolo / ordem no centro
        ctx.fillStyle = '#fcf8f0';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        if (n.type === 'event') {
          ctx.font = 'bold 12px "Cormorant Garamond", Georgia, serif';
          ctx.fillText(String(n.chrono_order || '•'), n.x, n.y + 0.5);
        } else if (n.type === 'character') {
          ctx.font = 'bold 13px "Cormorant Garamond", Georgia, serif';
          ctx.fillText(n.name.charAt(0).toUpperCase(), n.x, n.y + 0.5);
        } else {
          ctx.font = '13px Georgia, serif';
          ctx.fillText('◈', n.x, n.y + 0.5);
        }

        // Título abaixo do nó
        const label = n.name.length > 26 ? n.name.slice(0, 24) + '…' : n.name;
        ctx.font = isSelected
          ? 'bold 13px "Cormorant Garamond", Georgia, serif'
          : '600 12.5px "Cormorant Garamond", Georgia, serif';
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(252, 248, 240, 0.92)';
        ctx.fillRect(n.x - tw / 2 - 4, n.y + r + 5, tw + 8, 16);
        ctx.fillStyle = '#2b2118';
        ctx.fillText(label, n.x, n.y + r + 13);

        ctx.restore();
      }

      ctx.restore();
    }

    _bindEvents() {
      this._onResize = () => this.resize();
      window.addEventListener('resize', this._onResize);

      const getPos = (ev) => {
        const rect = this.canvas.getBoundingClientRect();
        return { sx: ev.clientX - rect.left, sy: ev.clientY - rect.top };
      };

      this.canvas.addEventListener('pointerdown', (ev) => {
        const { sx, sy } = getPos(ev);
        const w = this.screenToWorld(sx, sy);
        const hit = this._findNodeAt(w.x, w.y);
        this.pointerMoved = false;

        if (hit) {
          this.draggingNode = hit;
          // Guarda onde o nó foi agarrado, para ele não saltar até o ponteiro.
          this.dragStart = { sx, sy, dx: hit.x - w.x, dy: hit.y - w.y };
          this.canvas.setPointerCapture(ev.pointerId);
          this.energy = 0.5;
          this.startLoop();
        } else {
          this.isPanning = true;
          this.panStart = { x: sx, y: sy, camX: this.camX, camY: this.camY };
          this.canvas.setPointerCapture(ev.pointerId);
        }
      });

      this.canvas.addEventListener('pointermove', (ev) => {
        const { sx, sy } = getPos(ev);
        const w = this.screenToWorld(sx, sy);

        if (this.draggingNode) {
          // Tremor de até 3px continua contando como clique.
          if (!this.pointerMoved && Math.hypot(sx - this.dragStart.sx, sy - this.dragStart.sy) <= 3) {
            return;
          }
          this.pointerMoved = true;
          this.draggingNode.x = w.x + this.dragStart.dx;
          this.draggingNode.y = w.y + this.dragStart.dy;
          this.energy = 0.5;
          this.startLoop();
          return;
        }

        if (this.isPanning) {
          const dx = sx - this.panStart.x;
          const dy = sy - this.panStart.y;
          if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.pointerMoved = true;
          this.camX = this.panStart.camX + dx / this.zoom;
          this.camY = this.panStart.camY + dy / this.zoom;
          this.render();
          return;
        }

        const hit = this._findNodeAt(w.x, w.y);
        const nextHover = hit ? hit.id : null;
        if (nextHover !== this.hoveredNodeId) {
          this.hoveredNodeId = nextHover;
          this.canvas.style.cursor = hit ? 'pointer' : 'grab';
          this.render();
        }
      });

      const endPointer = (ev) => {
        if (this.draggingNode) {
          if (!this.pointerMoved) {
            this.selectedNodeId = this.draggingNode.id;
            this.onSelectNode(this.draggingNode);
          } else if (this.pinned) {
            this._savePositions();
          }
          this.draggingNode = null;
          if (this.canvas.hasPointerCapture(ev.pointerId)) {
            this.canvas.releasePointerCapture(ev.pointerId);
          }
          this.render();
        } else if (this.isPanning) {
          if (!this.pointerMoved) {
            this.selectedNodeId = null;
            this.onSelectNode(null);
          }
          this.isPanning = false;
          if (this.canvas.hasPointerCapture(ev.pointerId)) {
            this.canvas.releasePointerCapture(ev.pointerId);
          }
          this.render();
        }
      };

      this.canvas.addEventListener('pointerup', endPointer);
      this.canvas.addEventListener('pointercancel', endPointer);

      this.canvas.addEventListener(
        'wheel',
        (ev) => {
          ev.preventDefault();
          const factor = ev.deltaY < 0 ? 1.1 : 0.9;
          this.zoom = Math.max(0.35, Math.min(2.6, this.zoom * factor));
          this.render();
        },
        { passive: false }
      );
    }
  }

  window.StoryGraphView = StoryGraphView;
})();
