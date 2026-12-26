/**
 * auth.js — Login, cadastro, troca de senha e aprovação de usuários.
 * Carregado depois de app.js: usa state, api(), esc(), toast() e o modal de lá.
 */

const auth = {
  user: null,
  // Muda a cada limpeza de sessão: respostas de pedidos antigos são descartadas.
  epoch: 0,
  pendingCount: 0,
};

const AUTH_BROADCAST_KEY = 'storybook:auth-changed';

const DATA_DISCLAIMER =
  'Seu nome de usuário, e-mail e senha ficam armazenados neste servidor de forma criptografada. ' +
  'A senha é guardada como um hash irreversível: nem o administrador consegue vê-la. ' +
  'O administrador vê seu nome de usuário e e-mail para aprovar o acesso.' +
  ' As histórias ficam separadas por usuário, mas o conteúdo delas não é criptografado.';

const STATUS_LABEL = {
  pending: 'Aguardando aprovação',
  approved: 'Aprovado',
  blocked: 'Bloqueado',
};

function canUseApp() {
  return Boolean(auth.user && !auth.user.must_change_password);
}

// Posições do grafo separadas por usuário (os ids de história se repetem entre bases).
function graphStorageKey(storyId) {
  const key = `storybook:graph-pos:${auth.user.id}:${storyId}`;
  // O admin herda a base antiga, então herda também as posições salvas antes do login existir.
  if (auth.user.role === 'admin' && localStorage.getItem(key) === null) {
    const legacy = localStorage.getItem(`storybook:graph-pos:${storyId}`);
    if (legacy !== null) localStorage.setItem(key, legacy);
  }
  return key;
}

// ---------------------------------------------------------------------------
// Estado da sessão
// ---------------------------------------------------------------------------
function clearClientState() {
  auth.epoch++;
  auth.pendingCount = 0;
  destroyGraph();
  closeModal();
  modalTitle.textContent = '';
  Object.assign(state, {
    view: 'library',
    stories: [],
    current: null,
    tab: 'timeline',
    selectedNodeId: null,
    catalogQuery: '',
  });
  document.getElementById('app-root').innerHTML = '';
  document.getElementById('header-actions').innerHTML = '';
  document.getElementById('toast-container').innerHTML = '';
  renderAccountArea();
}

// Chamado por api(); devolve true quando o erro já foi tratado aqui.
function handleAuthError(err) {
  if (!auth.user) return false;
  if (err.status === 401 && err.code === 'unauthenticated') {
    auth.user = null;
    clearClientState();
    showLogin('Sua sessão expirou.');
    return true;
  }
  if (err.status === 403 && err.code === 'password_change_required') {
    auth.user.must_change_password = true;
    clearClientState();
    showForcedPasswordChange();
    return true;
  }
  return false;
}

// Avisa as outras abas de que o usuário deste navegador mudou.
function broadcastAuthChange() {
  try {
    localStorage.setItem(AUTH_BROADCAST_KEY, `${Date.now()}-${Math.random()}`);
  } catch {
    // armazenamento indisponível: as outras abas só percebem no próximo pedido
  }
}

function enterApp(user) {
  auth.user = user;
  if (user.must_change_password) {
    clearClientState();
    showForcedPasswordChange();
    return;
  }
  document.getElementById('app-root').innerHTML = '';
  renderAccountArea();
  loadLibrary().catch((err) => toast(err.message, true));
  refreshPendingCount();
}

async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch (err) {
    toast('Não foi possível sair. Tente novamente.', true);
    return;
  }
  auth.user = null;
  clearClientState();
  broadcastAuthChange();
  showLogin();
}

async function bootAuth() {
  const root = document.getElementById('app-root');
  let data;
  try {
    data = await api('/api/auth/me');
  } catch (err) {
    if (err.status === 401) {
      showLogin();
      return;
    }
    toast('Não foi possível falar com o servidor. Verifique se ele está rodando.', true);
    root.innerHTML = `
      <div class="empty-state">
        <div class="orn">❦</div>
        <h3>Servidor indisponível</h3>
        <p>Não foi possível verificar o seu acesso.</p>
        <button class="btn btn-primary" id="boot-retry">Tentar novamente</button>
      </div>
    `;
    document.getElementById('boot-retry').onclick = () => bootAuth();
    return;
  }
  enterApp(data.user);
}

// ---------------------------------------------------------------------------
// Área da conta no cabeçalho
// ---------------------------------------------------------------------------
function renderAccountArea() {
  const area = document.getElementById('account-area');
  const user = auth.user;
  if (!user) {
    area.hidden = true;
    area.innerHTML = '';
    return;
  }
  const ready = !user.must_change_password;
  area.hidden = false;
  area.innerHTML = `
    <span class="account-name" title="Usuário conectado">${esc(user.username)}</span>
    ${
      ready && user.role === 'admin'
        ? `<button type="button" class="btn btn-sm btn-ghost" id="acc-users">Usuários${
            auth.pendingCount
              ? ` <span class="account-badge" title="Cadastros pendentes">${Number(auth.pendingCount)}</span>`
              : ''
          }</button>`
        : ''
    }
    ${ready ? '<button type="button" class="btn btn-sm btn-ghost" id="acc-password">Trocar senha</button>' : ''}
    <button type="button" class="btn btn-sm btn-ghost" id="acc-logout">Sair</button>
  `;
  document.getElementById('acc-logout').onclick = () => logout();
  const users = document.getElementById('acc-users');
  if (users) users.onclick = () => showAdminUsers();
  const password = document.getElementById('acc-password');
  if (password) password.onclick = () => openChangePasswordModal();
}

function setPendingCount(users) {
  auth.pendingCount = users.filter((u) => u.status === 'pending').length;
  renderAccountArea();
}

async function refreshPendingCount() {
  if (!canUseApp() || auth.user.role !== 'admin') return;
  try {
    const data = await api('/api/admin/users');
    setPendingCount(data.users || []);
  } catch {
    // contagem é só informativa
  }
}

// ---------------------------------------------------------------------------
// Utilitários de formulário
// ---------------------------------------------------------------------------
function authErrorMessage(err) {
  if (!err.status) return 'Não foi possível falar com o servidor. Verifique sua conexão.';
  if (err.code === 'pending') return 'Seu cadastro ainda aguarda aprovação do administrador.';
  if (err.code === 'blocked') return 'Seu acesso está bloqueado. Fale com o administrador.';
  if (err.code === 'in_use') return 'Nome de usuário ou e-mail já está em uso.';
  if (err.code === 'rate_limited') {
    const minutes = Math.ceil(Number(err.retryAfter) / 60);
    const wait = minutes > 0 ? `cerca de ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}` : 'alguns minutos';
    return `Muitas tentativas. Aguarde ${wait} e tente novamente.`;
  }
  return err.message;
}

// Valida, desabilita o botão durante o envio e mostra o erro no próprio formulário.
function bindAuthForm(form, validate, send) {
  const errorBox = form.querySelector('.form-error');
  const button = form.querySelector('[type="submit"]');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (button.disabled) return;
    errorBox.textContent = '';
    const invalid = validate();
    if (invalid) {
      errorBox.textContent = invalid.message;
      document.getElementById(invalid.field).focus();
      return;
    }
    button.disabled = true;
    try {
      await send();
    } catch (err) {
      if (form.isConnected) errorBox.textContent = authErrorMessage(err);
    } finally {
      button.disabled = false;
    }
  });
}

function fieldValue(id) {
  return document.getElementById(id).value;
}

function passwordLengthError(password, field) {
  if (password.length < 10 || password.length > 128) {
    return { field, message: 'A senha deve ter de 10 a 128 caracteres.' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Telas: login e cadastro
// ---------------------------------------------------------------------------
function showLogin(notice = '') {
  const root = document.getElementById('app-root');
  root.innerHTML = `
    <section class="auth-screen">
      <div class="section-intro">
        <h1>Entrar</h1>
        <p>Acesse o seu arquivo de histórias.</p>
      </div>
      ${notice ? `<p class="auth-notice" role="alert">${esc(notice)}</p>` : ''}
      <form class="folio-box" id="login-form" method="post" novalidate>
        <div class="form-group">
          <label for="lg-login">Usuário ou e-mail</label>
          <input id="lg-login" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254" required />
        </div>
        <div class="form-group">
          <label for="lg-password">Senha</label>
          <input id="lg-password" type="password" autocomplete="current-password" required />
        </div>
        <p class="form-error" role="alert"></p>
        <button type="submit" class="btn btn-primary auth-submit">Entrar</button>
        <p class="auth-switch"><button type="button" class="link-btn" id="go-register">Criar conta</button></p>
      </form>
    </section>
  `;

  document.getElementById('go-register').onclick = () => showRegister();
  bindAuthForm(
    document.getElementById('login-form'),
    () => {
      if (!fieldValue('lg-login').trim()) return { field: 'lg-login', message: 'Informe o usuário ou e-mail.' };
      if (!fieldValue('lg-password')) return { field: 'lg-password', message: 'Informe a senha.' };
      return null;
    },
    async () => {
      let data;
      try {
        data = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ login: fieldValue('lg-login').trim(), password: fieldValue('lg-password') }),
        });
      } catch (err) {
        if (err.code === 'invalid_credentials') err.message = 'Usuário, e-mail ou senha incorretos.';
        throw err;
      }
      broadcastAuthChange();
      enterApp(data.user);
    }
  );
  document.getElementById('lg-login').focus();
}

function showRegister() {
  const root = document.getElementById('app-root');
  root.innerHTML = `
    <section class="auth-screen">
      <div class="section-intro">
        <h1>Criar conta</h1>
        <p>O acesso é liberado após a aprovação do administrador.</p>
      </div>
      <form class="folio-box" id="register-form" method="post" novalidate>
        <div class="form-group">
          <label for="rg-username">Nome de usuário</label>
          <input id="rg-username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="32" required />
          <div class="form-hint">De 3 a 32 caracteres: letras sem acento, números, ponto, hífen ou sublinhado.</div>
        </div>
        <div class="form-group">
          <label for="rg-email">E-mail</label>
          <input id="rg-email" type="email" autocomplete="email" maxlength="254" required />
        </div>
        <div class="form-group">
          <label for="rg-password">Senha</label>
          <input id="rg-password" type="password" autocomplete="new-password" required />
          <div class="form-hint">De 10 a 128 caracteres.</div>
        </div>
        <div class="form-group">
          <label for="rg-confirm">Confirmar senha</label>
          <input id="rg-confirm" type="password" autocomplete="new-password" required />
        </div>
        <p class="auth-disclaimer">${esc(DATA_DISCLAIMER)}</p>
        <p class="form-error" role="alert"></p>
        <button type="submit" class="btn btn-primary auth-submit">Criar conta</button>
        <p class="auth-switch"><button type="button" class="link-btn" id="go-login">Já tenho conta: entrar</button></p>
      </form>
    </section>
  `;

  document.getElementById('go-login').onclick = () => showLogin();
  const form = document.getElementById('register-form');
  bindAuthForm(
    form,
    () => {
      const username = fieldValue('rg-username').trim();
      const email = fieldValue('rg-email').trim();
      const password = fieldValue('rg-password');
      if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
        return {
          field: 'rg-username',
          message: 'Nome de usuário inválido: use de 3 a 32 letras sem acento, números, ponto, hífen ou sublinhado.',
        };
      }
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { field: 'rg-email', message: 'Informe um e-mail válido.' };
      }
      const lengthError = passwordLengthError(password, 'rg-password');
      if (lengthError) return lengthError;
      if (password !== fieldValue('rg-confirm')) {
        return { field: 'rg-confirm', message: 'As senhas não conferem.' };
      }
      return null;
    },
    async () => {
      await api('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          username: fieldValue('rg-username').trim(),
          email: fieldValue('rg-email').trim(),
          password: fieldValue('rg-password'),
        }),
      });
      if (form.isConnected) showRegisterSuccess();
    }
  );
  document.getElementById('rg-username').focus();
}

function showRegisterSuccess() {
  const root = document.getElementById('app-root');
  root.innerHTML = `
    <section class="auth-screen">
      <div class="empty-state">
        <div class="orn">❦</div>
        <h3 id="rg-done" tabindex="-1">Cadastro recebido</h3>
        <p>Sua conta aguarda a aprovação do administrador. Só depois disso será possível entrar.</p>
        <p class="auth-disclaimer">${esc(DATA_DISCLAIMER)}</p>
        <button type="button" class="btn btn-primary" id="go-login">Voltar ao login</button>
      </div>
    </section>
  `;
  document.getElementById('go-login').onclick = () => showLogin();
  document.getElementById('rg-done').focus();
}

// ---------------------------------------------------------------------------
// Troca de senha (obrigatória em tela própria; voluntária no modal)
// ---------------------------------------------------------------------------
function passwordFormHtml(cancelable) {
  return `
    <input type="text" autocomplete="username" value="${esc(auth.user.username)}" readonly hidden />
    <div class="form-group">
      <label for="pw-current">Senha atual</label>
      <input id="pw-current" type="password" autocomplete="current-password" required />
    </div>
    <div class="form-group">
      <label for="pw-new">Nova senha</label>
      <input id="pw-new" type="password" autocomplete="new-password" required />
      <div class="form-hint">De 10 a 128 caracteres.</div>
    </div>
    <div class="form-group">
      <label for="pw-confirm">Confirmar nova senha</label>
      <input id="pw-confirm" type="password" autocomplete="new-password" required />
    </div>
    <p class="form-error" role="alert"></p>
    ${
      cancelable
        ? `<div class="modal-footer">
             <button type="button" class="btn btn-ghost" id="pw-cancel">Cancelar</button>
             <button type="submit" class="btn btn-primary">Salvar nova senha</button>
           </div>`
        : '<button type="submit" class="btn btn-primary auth-submit">Salvar nova senha</button>'
    }
  `;
}

function bindPasswordForm(form, onSuccess) {
  bindAuthForm(
    form,
    () => {
      const current = fieldValue('pw-current');
      const next = fieldValue('pw-new');
      if (!current) return { field: 'pw-current', message: 'Informe a senha atual.' };
      const lengthError = passwordLengthError(next, 'pw-new');
      if (lengthError) return lengthError;
      if (next === current) return { field: 'pw-new', message: 'A nova senha deve ser diferente da atual.' };
      if (next !== fieldValue('pw-confirm')) return { field: 'pw-confirm', message: 'As senhas não conferem.' };
      return null;
    },
    async () => {
      let data;
      try {
        data = await api('/api/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({ currentPassword: fieldValue('pw-current'), newPassword: fieldValue('pw-new') }),
        });
      } catch (err) {
        if (err.code === 'invalid_credentials') err.message = 'Senha atual incorreta.';
        throw err;
      }
      onSuccess(data.user);
    }
  );
}

function showForcedPasswordChange() {
  const root = document.getElementById('app-root');
  root.innerHTML = `
    <section class="auth-screen">
      <div class="section-intro">
        <h1>Defina uma nova senha</h1>
        <p>Antes de continuar, troque a senha provisória.</p>
      </div>
      <form class="folio-box" id="password-form" method="post" novalidate>${passwordFormHtml(false)}</form>
    </section>
  `;
  bindPasswordForm(document.getElementById('password-form'), (user) => {
    toast('Senha alterada.');
    enterApp(user);
  });
  document.getElementById('pw-current').focus();
}

function openChangePasswordModal() {
  openModal('Trocar senha', `<form id="password-form" method="post" novalidate>${passwordFormHtml(true)}</form>`);
  const form = document.getElementById('password-form');
  document.getElementById('pw-cancel').onclick = closeModal;
  bindPasswordForm(form, (user) => {
    auth.user = user;
    renderAccountArea();
    if (form.isConnected) closeModal();
    toast('Senha alterada.');
  });
  document.getElementById('pw-current').focus();
}

// ---------------------------------------------------------------------------
// Administração de usuários
// ---------------------------------------------------------------------------
function formatDate(value) {
  if (!value) return '';
  // Datas no formato do SQLite ("AAAA-MM-DD HH:MM:SS") estão em UTC.
  const text =
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2} [\d:.]+$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('pt-BR');
}

function userActionsHtml(user) {
  if (user.role === 'admin' || user.id === auth.user.id) return '';
  const button = (action, label, style) =>
    `<button type="button" class="btn btn-sm ${style}" data-action="${action}" data-id="${esc(user.id)}">${label}</button>`;
  if (user.status === 'pending') return button('approve', 'Aprovar', 'btn-primary') + button('refuse', 'Recusar', 'btn-danger');
  if (user.status === 'approved') return button('block', 'Bloquear', 'btn-danger');
  return button('unblock', 'Desbloquear', '');
}

function userGroupHtml(title, users, emptyText) {
  if (!users.length && !emptyText) return '';
  return `
    <section class="catalog-section">
      <h2>${title} (${users.length})</h2>
      ${
        users.length
          ? `<ul class="user-list">${users
              .map(
                (u) => `
            <li class="user-row">
              <div class="user-info">
                <strong>${esc(u.username)}</strong>${u.role === 'admin' ? ' <span class="stat-pill">administrador</span>' : ''}
                <div class="user-email">${esc(u.email)}</div>
                <div class="user-meta">${esc(STATUS_LABEL[u.status] || u.status)} · cadastro em ${esc(formatDate(u.created_at))}</div>
              </div>
              <div class="user-actions">${userActionsHtml(u)}</div>
            </li>`
              )
              .join('')}</ul>`
          : `<p class="user-meta">${emptyText}</p>`
      }
    </section>
  `;
}

async function showAdminUsers() {
  if (!canUseApp() || auth.user.role !== 'admin') return;
  destroyGraph();
  closeModal();
  state.view = 'library';
  state.current = null;

  const root = document.getElementById('app-root');
  const headerActions = document.getElementById('header-actions');
  headerActions.innerHTML = '<button class="btn btn-ghost" id="hdr-library">← Biblioteca</button>';
  document.getElementById('hdr-library').onclick = () => loadLibrary();

  root.innerHTML = `
    <section id="admin-screen">
      <div class="section-intro">
        <h1 id="admin-title" tabindex="-1">Usuários</h1>
        <p>Aprove, recuse ou bloqueie o acesso de quem se cadastrou.</p>
      </div>
      <div id="admin-list"><p class="user-meta">Carregando usuários...</p></div>
    </section>
  `;
  const screen = document.getElementById('admin-screen');
  const list = document.getElementById('admin-list');
  document.getElementById('admin-title').focus();

  const load = async () => {
    let users;
    try {
      users = (await api('/api/admin/users')).users || [];
    } catch (err) {
      toast(err.message, true);
      if (screen.isConnected) list.innerHTML = '<p class="user-meta">Não foi possível carregar os usuários.</p>';
      return;
    }
    setPendingCount(users);
    // O admin pode ter saído desta tela enquanto a lista carregava.
    if (!screen.isConnected) return;

    const others = users.filter((u) => u.role !== 'admin' && u.id !== auth.user.id);
    const own = users.filter((u) => u.role === 'admin' || u.id === auth.user.id);
    const byStatus = (status) => others.filter((u) => u.status === status);
    list.innerHTML = `
      ${
        others.length
          ? userGroupHtml('Aguardando aprovação', byStatus('pending'), 'Nenhum cadastro aguardando aprovação.') +
            userGroupHtml('Aprovados', byStatus('approved')) +
            userGroupHtml('Bloqueados', byStatus('blocked'))
          : `<div class="empty-state">
               <div class="orn">✦</div>
               <h3>Nenhum cadastro por enquanto</h3>
               <p>Quando alguém criar uma conta, o pedido aparecerá aqui para aprovação.</p>
             </div>`
      }
      ${userGroupHtml('Administração', own)}
    `;

    list.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const { action, id } = btn.dataset;
        const user = users.find((u) => String(u.id) === id);
        if (!user) return;
        if (action === 'refuse' && !confirm(`Recusar e excluir o cadastro de "${user.username}"?`)) return;
        if (action === 'block' && !confirm(`Bloquear o acesso de "${user.username}"?`)) return;

        const url = `/api/admin/users/${encodeURIComponent(id)}`;
        list.querySelectorAll('[data-action]').forEach((b) => (b.disabled = true));
        try {
          if (action === 'refuse') await api(url, { method: 'DELETE' });
          else await api(`${url}/${action === 'block' ? 'block' : 'approve'}`, { method: 'POST' });
          toast(
            {
              approve: 'Cadastro aprovado.',
              refuse: 'Cadastro recusado.',
              block: 'Usuário bloqueado.',
              unblock: 'Usuário desbloqueado.',
            }[action]
          );
        } catch (err) {
          toast(err.message, true);
        }
        await load();
        if (screen.isConnected) document.getElementById('admin-title').focus();
      });
    });
  };

  await load();
}

// ---------------------------------------------------------------------------
// Inicialização
// ---------------------------------------------------------------------------
window.addEventListener('storage', (ev) => {
  if (ev.key === AUTH_BROADCAST_KEY) location.reload();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshPendingCount();
});
bootAuth();
