/**
 * pi-swarm frontend preload bridge.
 *
 * Replaces Antigravity's Electron/VSCode sidecar_sdk preload so the 1:1
 * Swarm Board UI works seamlessly in a standalone browser:
 *  - Exposes window.sidecar { conversationId, fetch, ui: { toggleConversation, toggleAuxPane } }
 *  - Syncs Antigravity's 20 CSS theme tokens for Light & Dark modes
 *  - Auto-selects the active swarm when opened at `/`
 *  - Injects a theme toggle and multi-swarm selector into .header-row
 *  - Implements #pi-worker-drawer (Slide-Over Worker Inspector)
 */
(() => {
  const THEME_STORAGE_KEY = 'pi-swarm-theme';
  const params = new URLSearchParams(window.location.search);

  const LIGHT_TOKENS = {
    '--background': '#f7f7f8',
    '--foreground': '#1d1f21',
    '--card': '#ffffff',
    '--card-foreground': '#1d1f21',
    '--card-border': 'rgba(0, 0, 0, 0.1)',
    '--border': 'rgba(0, 0, 0, 0.08)',
    '--primary': '#007acc',
    '--primary-foreground': '#ffffff',
    '--secondary': '#e6e7e9',
    '--secondary-foreground': '#3d4348',
    '--muted': '#eff0f1',
    '--muted-foreground': '#5d676f',
    '--accent': 'rgba(29, 31, 33, 0.06)',
    '--accent-foreground': '#1d1f21',
    '--error': '#cb3d3d',
    '--placeholder': '#9da5ab',
    '--code-foreground': '#1d1f21',
    '--ring': 'rgba(0, 122, 204, 0.7)',
    '--font-family': '"Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    '--editor-font-family': '"Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  };

  const DARK_TOKENS = {
    '--background': '#141517',
    '--foreground': '#eceef0',
    '--card': '#1b1d21',
    '--card-foreground': '#eceef0',
    '--card-border': 'rgba(255, 255, 255, 0.1)',
    '--border': 'rgba(255, 255, 255, 0.08)',
    '--primary': '#4daafc',
    '--primary-foreground': '#0b1926',
    '--secondary': '#272a30',
    '--secondary-foreground': '#c8cdd3',
    '--muted': '#1f2227',
    '--muted-foreground': '#8f98a2',
    '--accent': 'rgba(255, 255, 255, 0.08)',
    '--accent-foreground': '#eceef0',
    '--error': '#f26d6d',
    '--placeholder': '#69727c',
    '--code-foreground': '#eceef0',
    '--ring': 'rgba(77, 170, 252, 0.7)',
    '--font-family': '"Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    '--editor-font-family': '"Google Sans Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  };

  function lsGet(k) {
    try { return localStorage.getItem(k); } catch { return null; }
  }
  function lsSet(k, v) {
    try { localStorage.setItem(k, v); } catch {}
  }

  function detectInitialTheme() {
    const saved = lsGet(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    try {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  }

  let currentTheme = detectInitialTheme();

  function applyTheme(theme) {
    currentTheme = theme === 'dark' ? 'dark' : 'light';
    const tokens = currentTheme === 'dark' ? DARK_TOKENS : LIGHT_TOKENS;
    const root = document.documentElement;
    root.dataset.theme = currentTheme;
    root.style.colorScheme = currentTheme;
    for (const [k, v] of Object.entries(tokens)) {
      root.style.setProperty(k, v);
    }
    const btn = document.getElementById('pi-theme-toggle');
    if (btn) {
      btn.setAttribute('aria-label', currentTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
      btn.title = currentTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
      btn.innerHTML = currentTheme === 'dark' ? SUN_ICON : MOON_ICON;
    }
  }

  const SUN_ICON = '<svg class="icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>';
  const MOON_ICON = '<svg class="icon" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 9.9A5.5 5.5 0 0 1 6.1 2.8a5.5 5.5 0 1 0 7.1 7.1z"/></svg>';

  applyTheme(currentTheme);

  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener?.('change', (e) => {
      if (!lsGet(THEME_STORAGE_KEY)) applyTheme(e.matches ? 'dark' : 'light');
    });
  } catch {}

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  function showToast(text) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function decodeFileUri(uri) {
    if (typeof uri !== 'string') return '';
    if (!uri.startsWith('file://')) return uri;
    try {
      const u = new URL(uri);
      let p = decodeURIComponent(u.pathname);
      if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
      return p;
    } catch {
      return uri;
    }
  }

  // ---------- Worker Inspector Drawer ----------
  const drawer = {
    open: false,
    convId: '',
    timer: 0,
    inFlight: false,
    lastKey: '',
    expandedThinking: new Set(),
  };

  function injectStyles() {
    if (document.getElementById('pi-preload-styles')) return;
    const style = document.createElement('style');
    style.id = 'pi-preload-styles';
    style.textContent = `
      .pi-hdr-controls {
        display: inline-flex; align-items: center; gap: 6px; flex: none;
      }
      .pi-swarm-select-wrap {
        position: relative; display: inline-flex; align-items: center;
      }
      .pi-swarm-select {
        appearance: none; -webkit-appearance: none;
        height: 24px; max-width: 190px; padding: 0 20px 0 8px;
        border: 1px solid var(--sw-line); border-radius: var(--r-md, 6px);
        background: var(--sw-fill); color: var(--sw-fg-2);
        font-size: var(--text-xs, 12px); font-weight: 500;
        text-overflow: ellipsis; white-space: nowrap; overflow: hidden;
        cursor: pointer; transition: background-color 0.12s ease, color 0.12s ease;
      }
      .pi-swarm-select:hover { background: var(--sw-press); color: var(--sw-fg); }
      .pi-swarm-select option { background: var(--sw-card); color: var(--sw-fg); }
      .pi-swarm-select-wrap::after {
        content: ""; position: absolute; right: 7px; top: 50%;
        width: 6px; height: 6px; margin-top: -4px;
        border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor;
        color: var(--sw-fg-faint); transform: rotate(45deg) scale(0.8); pointer-events: none;
      }
      .pi-theme-btn {
        width: 24px; height: 24px; border-radius: var(--r-md, 6px);
        display: inline-flex; align-items: center; justify-content: center;
        border: 0; background: transparent; color: var(--sw-fg-muted);
        cursor: pointer; transition: background-color 0.12s ease, color 0.12s ease;
      }
      .pi-theme-btn:hover { background: var(--sw-hover); color: var(--sw-fg); }

      #pi-worker-drawer {
        position: fixed; inset: 0; z-index: 48;
        display: flex; justify-content: flex-end;
        pointer-events: none; opacity: 0;
        transition: opacity 0.18s ease;
      }
      #pi-worker-drawer.open {
        pointer-events: auto; opacity: 1;
      }
      .pi-wd-backdrop {
        position: absolute; inset: 0;
        background: rgba(0, 0, 0, 0.36);
        backdrop-filter: blur(1px);
      }
      .pi-wd-panel {
        position: relative; z-index: 1;
        width: min(560px, 94vw); height: 100%;
        background: var(--sw-card); color: var(--sw-fg);
        border-left: 1px solid var(--sw-card-border);
        box-shadow: -8px 0 32px rgba(0, 0, 0, 0.22);
        display: flex; flex-direction: column;
        transform: translateX(24px);
        transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
      }
      #pi-worker-drawer.open .pi-wd-panel {
        transform: translateX(0);
      }
      .pi-wd-head {
        display: flex; align-items: center; gap: 12px;
        padding: 14px 16px;
        border-bottom: 1px solid var(--sw-line);
        background: var(--sw-bg);
      }
      .pi-wd-av {
        width: 36px; height: 32px; border-radius: 8px;
        display: grid; place-items: center; flex: none;
        background: var(--sw-fill);
        box-shadow: inset 0 0 0 1px var(--sw-border);
      }
      .pi-wd-av img { width: 22px; height: 18px; image-rendering: pixelated; }
      .pi-wd-title { flex: 1; min-width: 0; }
      .pi-wd-name-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
      .pi-wd-name { font-size: 14px; font-weight: 600; color: var(--sw-fg); }
      .pi-wd-role {
        font-size: 11px; font-weight: 500; padding: 1px 6px; border-radius: 999px;
        background: var(--sw-fill); color: var(--sw-fg-muted);
      }
      .pi-wd-status {
        display: inline-flex; align-items: center; gap: 5px;
        font-size: 11.5px; font-weight: 500; color: var(--sw-fg-muted);
      }
      .pi-wd-status i {
        width: 7px; height: 7px; border-radius: 50%; background: var(--sw-fg-faint);
      }
      .pi-wd-status.working { color: var(--sw-success); }
      .pi-wd-status.working i { background: var(--sw-success); }
      .pi-wd-status.waiting i { box-shadow: inset 0 0 0 1.5px var(--sw-fg-faint); background: transparent; }
      .pi-wd-status.killed { text-decoration: line-through; }
      .pi-wd-sub {
        margin-top: 2px; font-size: 11.5px; color: var(--sw-fg-muted);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pi-wd-meta {
        display: flex; flex-wrap: wrap; gap: 6px;
        padding: 10px 16px;
        border-bottom: 1px solid var(--sw-line);
        background: var(--sw-card);
        font-size: 11.5px; color: var(--sw-fg-muted);
      }
      .pi-wd-tag {
        display: inline-flex; align-items: center; gap: 4px;
        max-width: 100%; padding: 2px 8px; border-radius: 999px;
        background: var(--sw-fill); color: var(--sw-fg-2);
        font-family: var(--sw-mono); font-size: 11px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pi-wd-body {
        flex: 1; min-height: 0; overflow-y: auto;
        padding: 14px 16px 24px;
        display: flex; flex-direction: column; gap: 10px;
      }
      .pi-wd-empty {
        margin: 24px auto; text-align: center;
        font-size: 13px; color: var(--sw-fg-muted);
      }
      .pi-wd-step {
        border: 1px solid var(--sw-border); border-radius: var(--r-lg, 8px);
        padding: 10px 12px; background: var(--sw-bg);
        font-size: 12.5px; line-height: 1.5;
      }
      .pi-wd-step.user {
        border-color: color-mix(in srgb, var(--sw-primary) 28%, var(--sw-border));
        background: color-mix(in srgb, var(--sw-primary) 5%, var(--sw-bg));
      }
      .pi-wd-step.error {
        border-color: color-mix(in srgb, var(--sw-error) 40%, var(--sw-border));
        background: color-mix(in srgb, var(--sw-error) 8%, var(--sw-bg));
      }
      .pi-wd-sh {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        margin-bottom: 4px;
        font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em;
        color: var(--sw-fg-muted);
      }
      .pi-wd-sh .idx { font-family: var(--sw-mono); font-weight: 500; color: var(--sw-fg-faint); }
      .pi-wd-text {
        white-space: pre-wrap; word-break: break-word; color: var(--sw-fg);
        font-size: 12.5px;
      }
      .pi-wd-think {
        margin: 4px 0 6px; padding: 6px 8px; border-radius: var(--r-md, 6px);
        background: var(--sw-fill); color: var(--sw-fg-muted);
        font-size: 11.5px; line-height: 1.45;
      }
      .pi-wd-think summary { cursor: pointer; font-weight: 500; color: var(--sw-fg-2); user-select: none; }
      .pi-wd-think pre { margin: 6px 0 0; padding: 0; background: none; white-space: pre-wrap; word-break: break-word; font-family: var(--sw-font); font-size: 11.5px; }
      .pi-wd-calls { display: flex; flex-direction: column; gap: 4px; margin: 4px 0; }
      .pi-wd-call {
        display: flex; align-items: baseline; gap: 6px;
        padding: 4px 8px; border-radius: var(--r-sm, 4px);
        background: var(--sw-fill); font-family: var(--sw-mono); font-size: 11px;
      }
      .pi-wd-call b { color: var(--sw-primary); font-weight: 600; flex: none; }
      .pi-wd-call span { color: var(--sw-fg-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
      .pi-wd-res {
        display: inline-flex; align-items: center; gap: 6px;
        font-family: var(--sw-mono); font-size: 11px; color: var(--sw-fg-muted);
      }
      .pi-wd-res .st { padding: 0 5px; border-radius: 4px; font-weight: 600; }
      .pi-wd-res .st.DONE { color: var(--sw-success); background: color-mix(in srgb, var(--sw-success) 15%, transparent); }
      .pi-wd-res .st.ERROR { color: var(--sw-error); background: color-mix(in srgb, var(--sw-error) 15%, transparent); }
      .pi-wd-res .st.RUNNING { color: var(--sw-primary); background: color-mix(in srgb, var(--sw-primary) 15%, transparent); }
    `;
    document.head.appendChild(style);
  }

  function ensureDrawer() {
    let el = document.getElementById('pi-worker-drawer');
    if (el) return el;
    injectStyles();
    el = document.createElement('div');
    el.id = 'pi-worker-drawer';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'Worker inspector');
    el.innerHTML = `
      <div class="pi-wd-backdrop" data-pi-close></div>
      <aside class="pi-wd-panel">
        <div class="pi-wd-head">
          <div class="pi-wd-av" id="pi-wd-av"></div>
          <div class="pi-wd-title">
            <div class="pi-wd-name-row">
              <span class="pi-wd-name" id="pi-wd-name">Worker</span>
              <span class="pi-wd-role" id="pi-wd-role"></span>
              <span class="pi-wd-status" id="pi-wd-status"><i></i><span></span></span>
            </div>
            <div class="pi-wd-sub" id="pi-wd-sub"></div>
          </div>
          <button type="button" class="icon-btn" id="pi-wd-close" data-pi-close title="Close (Esc)" aria-label="Close">
            <svg class="icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
          </button>
        </div>
        <div class="pi-wd-meta hidden" id="pi-wd-meta"></div>
        <div class="pi-wd-body" id="pi-wd-body"><div class="pi-wd-empty">Loading transcript…</div></div>
      </aside>
    `;
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-pi-close]')) closeDrawer();
    });
    document.body.appendChild(el);
    return el;
  }

  function closeDrawer() {
    drawer.open = false;
    drawer.convId = '';
    drawer.lastKey = '';
    clearTimeout(drawer.timer);
    drawer.timer = 0;
    const el = document.getElementById('pi-worker-drawer');
    if (el) el.classList.remove('open');
  }

  function formatArgs(args) {
    if (!args || typeof args !== 'object') return '';
    const parts = [];
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null || v === '') continue;
      let s = typeof v === 'string' ? v : JSON.stringify(v);
      if (s.length > 80) s = s.slice(0, 77) + '…';
      parts.push(`${k}=${s}`);
      if (parts.length >= 4) break;
    }
    return parts.join(' ');
  }

  function renderWorkerData(data) {
    const m = data.member || {};
    const name = m.name || data.name || drawer.convId;
    const av = document.getElementById('pi-wd-av');
    if (av) {
      if (window.SwarmHive?.beeSrc) {
        av.innerHTML = `<img src="${window.SwarmHive.beeSrc(name)}" alt="" width="22" height="18">`;
      } else {
        av.textContent = name.slice(0, 2).toUpperCase();
      }
    }
    const nameEl = document.getElementById('pi-wd-name');
    if (nameEl) nameEl.textContent = `@${name}`;
    const roleEl = document.getElementById('pi-wd-role');
    if (roleEl) {
      roleEl.textContent = m.role || 'worker';
      roleEl.classList.toggle('hidden', !m.role);
    }
    const st = m.killed ? 'killed' : (m.status || (m.wake_mode === 'mentions' || m.wake_mode === 'anything' ? 'waiting' : 'working'));
    const stEl = document.getElementById('pi-wd-status');
    if (stEl) {
      stEl.className = `pi-wd-status ${st}`;
      stEl.querySelector('span').textContent = st === 'working' ? 'Active' : st === 'waiting' ? 'Waiting' : st === 'killed' ? 'Killed' : st;
    }
    const subEl = document.getElementById('pi-wd-sub');
    if (subEl) subEl.textContent = m.conversation_id || drawer.convId;

    const metaEl = document.getElementById('pi-wd-meta');
    if (metaEl) {
      const tags = [];
      if (m.model) tags.push(`model: ${m.model}`);
      if (m.workspace_mode || m.workspace) {
        const ws = [m.workspace_mode, m.workspace].filter(Boolean).join(' · ');
        tags.push(`ws: ${ws}`);
      }
      if (Array.isArray(m.channels) && m.channels.length) {
        tags.push(`channels: ${m.channels.map((c) => (c === '*' ? '*' : '#' + c)).join(', ')}`);
      }
      tags.push(`steps: ${data.steps?.length || 0}`);
      metaEl.innerHTML = tags.map((t) => `<span class="pi-wd-tag" title="${esc(t)}">${esc(t)}</span>`).join('');
      metaEl.classList.toggle('hidden', !tags.length);
    }

    const bodyEl = document.getElementById('pi-wd-body');
    if (!bodyEl) return;
    const steps = Array.isArray(data.steps) ? data.steps : [];
    const renderKey = `${name}|${st}|${m.model || ''}|${steps.length}|${steps[steps.length - 1]?.type || ''}|${steps[steps.length - 1]?.status || ''}|${String(steps[steps.length - 1]?.content || '').length}`;
    if (renderKey === drawer.lastKey) return;

    const nearBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 60;
    drawer.lastKey = renderKey;

    if (!steps.length) {
      bodyEl.innerHTML = `<div class="pi-wd-empty">No transcript steps recorded yet for @${esc(name)}.</div>`;
      return;
    }

    bodyEl.innerHTML = steps.map((step, idx) => {
      const i = Number.isFinite(step.step_index) ? step.step_index : idx;
      if (step.type === 'USER_INPUT') {
        return `<div class="pi-wd-step user">
          <div class="pi-wd-sh"><span>Prompt</span><span class="idx">#${i}</span></div>
          <div class="pi-wd-text">${esc(step.content || step.text || '')}</div>
        </div>`;
      }
      if (step.type === 'ERROR_MESSAGE') {
        return `<div class="pi-wd-step error">
          <div class="pi-wd-sh"><span>Error</span><span class="idx">#${i}</span></div>
          <div class="pi-wd-text">${esc(step.error || step.content || 'Unknown error')}</div>
        </div>`;
      }
      if (step.type === 'GENERIC') {
        const status = String(step.status || 'DONE');
        const label = step.tool_name || step.tool || step.name || 'Step result';
        const detail = step.error || step.summary || step.content || '';
        return `<div class="pi-wd-step">
          <div class="pi-wd-sh"><span>${esc(label)}</span><span class="idx">#${i}</span></div>
          <div class="pi-wd-res"><span class="st ${esc(status)}">${esc(status)}</span>${detail ? `<span>${esc(detail)}</span>` : ''}</div>
        </div>`;
      }
      if (step.type === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
        const think = typeof step.thinking === 'string' && step.thinking.trim() ? step.thinking.trim() : '';
        const text = typeof step.content === 'string' && step.content.trim() ? step.content.trim() : '';
        const openAttr = drawer.expandedThinking.has(i) ? ' open' : '';
        return `<div class="pi-wd-step">
          <div class="pi-wd-sh"><span>Assistant</span><span class="idx">#${i}</span></div>
          ${think ? `<details class="pi-wd-think" data-think-idx="${i}"${openAttr}><summary>Thinking</summary><pre>${esc(think)}</pre></details>` : ''}
          ${calls.length ? `<div class="pi-wd-calls">${calls.map((c) => `<div class="pi-wd-call"><b>${esc(c.name || 'tool')}</b><span>${esc(formatArgs(c.args))}</span></div>`).join('')}</div>` : ''}
          ${text ? `<div class="pi-wd-text">${esc(text)}</div>` : ''}
        </div>`;
      }
      return `<div class="pi-wd-step">
        <div class="pi-wd-sh"><span>${esc(step.type || 'Step')}</span><span class="idx">#${i}</span></div>
        <div class="pi-wd-text">${esc(step.content || JSON.stringify(step))}</div>
      </div>`;
    }).join('');

    bodyEl.querySelectorAll('details.pi-wd-think').forEach((d) => {
      d.addEventListener('toggle', () => {
        const idx = Number(d.dataset.thinkIdx);
        if (d.open) drawer.expandedThinking.add(idx);
        else drawer.expandedThinking.delete(idx);
      });
    });

    if (nearBottom) bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  async function refreshDrawer() {
    if (!drawer.open || !drawer.convId || drawer.inFlight) return;
    drawer.inFlight = true;
    try {
      const q = new URLSearchParams({ conversationId: drawer.convId });
      if (window.sidecar.conversationId) q.set('swarmId', window.sidecar.conversationId);
      const res = await fetch(`/api/worker?${q}`);
      if (res.ok) {
        const data = await res.json();
        if (drawer.open) renderWorkerData(data);
      }
    } catch {
      // retry on next interval
    } finally {
      drawer.inFlight = false;
      if (drawer.open) {
        clearTimeout(drawer.timer);
        drawer.timer = setTimeout(refreshDrawer, 1500);
      }
    }
  }

  function toggleConversation(convId) {
    if (!convId) return;
    if (drawer.open && drawer.convId === convId) {
      closeDrawer();
      return;
    }
    const el = ensureDrawer();
    drawer.open = true;
    drawer.convId = convId;
    drawer.lastKey = '';
    drawer.expandedThinking.clear();
    const bodyEl = document.getElementById('pi-wd-body');
    if (bodyEl) bodyEl.innerHTML = '<div class="pi-wd-empty">Loading transcript…</div>';
    el.classList.add('open');
    refreshDrawer();
  }

  function toggleAuxPane(opts) {
    const uri = opts?.uri || '';
    const path = decodeFileUri(uri);
    if (!path) return;
    if (/\.(png|jpe?g|webp)$/i.test(path)) {
      const conv = window.sidecar.conversationId || '';
      const frameUrl = `/api/frame?conversationId=${encodeURIComponent(conv)}&path=${encodeURIComponent(path)}`;
      window.open(frameUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(path).then(
        () => showToast(`Copied file path: ${path}`),
        () => showToast(`File: ${path}`),
      );
    } else {
      showToast(`File: ${path}`);
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawer.open) {
      e.preventDefault();
      e.stopPropagation();
      closeDrawer();
    }
  });

  // ---------- Header Controls & Auto-Swarm Selection ----------
  const initialConv = params.get('conversationId') || '';

  window.sidecar = {
    conversationId: initialConv,
    fetch: (url, init) => fetch(url, init),
    ui: {
      toggleConversation,
      toggleAuxPane,
    },
  };

  function ensureHeaderControls() {
    const row = document.querySelector('.header-row');
    if (!row) return null;
    let wrap = document.getElementById('pi-hdr-controls');
    if (!wrap) {
      injectStyles();
      wrap = document.createElement('div');
      wrap.id = 'pi-hdr-controls';
      wrap.className = 'pi-hdr-controls';
      wrap.innerHTML = `
        <span class="pi-swarm-select-wrap hidden" id="pi-swarm-select-wrap">
          <select id="pi-swarm-select" class="pi-swarm-select" aria-label="Switch swarm" title="Switch swarm"></select>
        </span>
        <button type="button" id="pi-theme-toggle" class="pi-theme-btn"></button>
      `;
      const live = document.getElementById('live');
      if (live && live.parentNode === row) row.insertBefore(wrap, live);
      else row.appendChild(wrap);

      const themeBtn = document.getElementById('pi-theme-toggle');
      themeBtn.addEventListener('click', () => {
        const next = currentTheme === 'dark' ? 'light' : 'dark';
        lsSet(THEME_STORAGE_KEY, next);
        applyTheme(next);
      });

      const select = document.getElementById('pi-swarm-select');
      select.addEventListener('change', () => {
        const nextId = select.value;
        if (!nextId) return;
        window.sidecar.conversationId = nextId;
        const u = new URL(window.location.href);
        u.searchParams.set('conversationId', nextId);
        window.history.replaceState(null, '', u.toString());
        if (drawer.open) closeDrawer();
      });
    }
    applyTheme(currentTheme);
    return wrap;
  }

  let lastSwarmsSig = '';
  async function syncSwarms() {
    try {
      const res = await fetch('/api/swarms');
      if (!res.ok) return;
      const data = await res.json();
      const swarms = Array.isArray(data?.swarms) ? data.swarms : [];
      if (!window.sidecar.conversationId) {
        const pick = data.active || swarms[0]?.id || '';
        if (pick) window.sidecar.conversationId = pick;
      }
      ensureHeaderControls();
      const wrap = document.getElementById('pi-swarm-select-wrap');
      const select = document.getElementById('pi-swarm-select');
      if (!wrap || !select) return;
      wrap.classList.toggle('hidden', swarms.length <= 1);
      if (swarms.length > 1) {
        const sig = `${window.sidecar.conversationId}|${swarms.map((s) => `${s.id}:${s.title}:${s.memberCount}`).join(',')}`;
        if (sig !== lastSwarmsSig) {
          lastSwarmsSig = sig;
          select.innerHTML = swarms.map((s) => {
            const label = s.title ? `${s.title} (${s.memberCount})` : s.id;
            const sel = s.id === window.sidecar.conversationId ? ' selected' : '';
            return `<option value="${esc(s.id)}"${sel}>${esc(label)}</option>`;
          }).join('');
        }
      }
    } catch {
      // server may still be starting
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      ensureHeaderControls();
      syncSwarms();
    });
  } else {
    ensureHeaderControls();
    syncSwarms();
  }
  setInterval(syncSwarms, 5000);
})();
