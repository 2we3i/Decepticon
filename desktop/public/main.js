// Decepticon Desktop — common UI glue (everything except the Chat tab,
// which lives in chat.js).
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

  // ─── toast ─────────────────────────────────────────────────────────
  let toastTimer = null;
  function toast(msg, kind) {
    const t = $('toast');
    if (!t) return;
    t.className = 'toast ' + (kind === 'bad' ? 'bad' : kind === 'ok' ? 'ok' : '');
    t.innerHTML = '';
    const text = document.createElement('span'); text.textContent = msg; t.appendChild(text);
    const close = document.createElement('button'); close.textContent = '\u00d7'; close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', () => { t.classList.add('hidden'); });
    t.appendChild(close);
    t.classList.remove('hidden');
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    const dur = Math.max(4000, Math.min(15000, String(msg).length * 80));
    toastTimer = setTimeout(() => { t.classList.add('hidden'); toastTimer = null; }, dur);
  }
  window.__desktopToast = toast;

  // ─── fetch helper with button busy-state ──────────────────────────
  async function api(path, opts = {}, btn) {
    const orig = btn && btn.textContent;
    if (btn) { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = 'Working…'; }
    try {
      const r = await fetch(path, opts);
      let body;
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('application/json')) body = await r.json();
      else body = await r.text();
      if (!r.ok) {
        const err = (body && body.error) || (typeof body === 'string' && body) || `HTTP ${r.status}`;
        const e = new Error(err); e.status = r.status; e.body = body; throw e;
      }
      return body;
    } finally {
      if (btn) { btn.disabled = false; btn.removeAttribute('aria-busy'); if (orig) btn.textContent = orig; }
    }
  }
  window.__desktopApi = api;

  // ─── tabs with ARIA + arrow-key nav ───────────────────────────────
  const tabButtons = Array.from(document.querySelectorAll('nav.tabs [role="tab"]'));
  function selectTab(name) {
    for (const btn of tabButtons) {
      const on = btn.dataset.tab === name;
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(btn.getAttribute('aria-controls'));
      if (panel) { panel.classList.toggle('active', on); if (on) panel.removeAttribute('hidden'); else panel.setAttribute('hidden', ''); }
    }
    if (name === 'providers') refreshProviders();
    else if (name === 'engagements') refreshEngagements();
    else if (name === 'services') { refreshServices(); refreshPatches(); }
    else if (name === 'settings') refreshSettings();
    else if (name === 'chat' && window.__chatRefresh) window.__chatRefresh();
  }
  tabButtons.forEach((btn, i) => {
    btn.addEventListener('click', () => selectTab(btn.dataset.tab));
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        const next = tabButtons[(i + dir + tabButtons.length) % tabButtons.length];
        next.focus(); selectTab(next.dataset.tab);
      } else if (e.key === 'Home') { e.preventDefault(); tabButtons[0].focus(); selectTab(tabButtons[0].dataset.tab); }
      else if (e.key === 'End') { e.preventDefault(); tabButtons.at(-1).focus(); selectTab(tabButtons.at(-1).dataset.tab); }
    });
  });

  // ─── health poll ──────────────────────────────────────────────────
  async function pollHealth() {
    try {
      const h = await (await fetch('/api/health')).json();
      const el = $('health');
      const cls = (h && h.ok) ? 'ok' : 'bad';
      el.className = 'health ' + cls;
      $('health-text').textContent = (h.platform || '') + ' · ' + (h.langgraph_reachable ? 'langgraph up' : 'langgraph down') + (h.bin_exists ? '' : ' · bin missing');
      const sp = $('svc-project'); if (sp) sp.textContent = h.project_label || '?';
    } catch {
      $('health').className = 'health bad';
      $('health-text').textContent = 'helper unreachable';
    }
  }
  pollHealth();
  setInterval(pollHealth, 5000);

  // ─── providers ────────────────────────────────────────────────────
  let providersCache = [];
  async function refreshProviders() {
    try {
      const r = await api('/api/providers');
      providersCache = r.providers || [];
      const host = $('providers');
      host.innerHTML = '';
      for (const p of providersCache) {
        const card = document.createElement('div');
        card.className = 'provider' + (p.stored ? ' stored' : '') + (p.active ? ' active' : '');
        const left = document.createElement('div');
        const name = document.createElement('div'); name.className = 'name'; name.textContent = p.name;
        const meta = document.createElement('div'); meta.className = 'meta';
        const flags = [];
        if (p.active) flags.push('Active');
        if (p.stored) flags.push(p.oauth ? 'OAuth token stored' : 'Key stored ' + p.preview);
        else flags.push(p.oauth ? 'not yet onboarded' : 'no key');
        flags.push(p.env_name || '(no env var)');
        meta.textContent = flags.join(' · ');
        left.appendChild(name); left.appendChild(meta);
        const note = document.createElement('div'); note.className = 'meta'; note.textContent = p.note; left.appendChild(note);
        card.appendChild(left);

        const actions = document.createElement('div'); actions.className = 'actions';
        if (!p.active && p.stored) {
          const b = document.createElement('button'); b.className = 'btn small ghost'; b.textContent = 'Make active';
          b.addEventListener('click', async () => {
            try { await api('/api/providers/' + p.id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ make_priority: true, key: '' }) }, b); toast(p.name + ' is now active', 'ok'); refreshProviders(); }
            catch (e) { toast(e.message, 'bad'); }
          });
          actions.appendChild(b);
        }
        if (p.stored && p.env_name) {
          const b = document.createElement('button'); b.className = 'btn small ghost'; b.textContent = 'Remove';
          b.addEventListener('click', async () => {
            if (!confirm('Remove stored credential for ' + p.name + '?')) return;
            try { await api('/api/providers/' + p.id, { method: 'DELETE' }, b); toast(p.name + ' removed', 'ok'); refreshProviders(); }
            catch (e) { toast(e.message, 'bad'); }
          });
          actions.appendChild(b);
        }
        card.appendChild(actions);
        host.appendChild(card);
      }
      // Populate add-provider select
      const sel = $('pr-id');
      const cur = sel.value;
      sel.innerHTML = '';
      for (const p of providersCache) {
        const opt = document.createElement('option'); opt.value = p.id; opt.textContent = p.name + (p.oauth ? ' (OAuth — onboard in terminal)' : ''); if (p.oauth) opt.disabled = true;
        sel.appendChild(opt);
      }
      if (cur && providersCache.some(p => p.id === cur && !p.oauth)) sel.value = cur;
      updateProviderNote();
    } catch (e) { toast('Load providers failed: ' + e.message, 'bad'); }
  }
  function updateProviderNote() {
    const id = $('pr-id').value;
    const p = providersCache.find(x => x.id === id);
    if (!p) return;
    $('pr-note').textContent = p.note + (p.oauth ? ' (API key cannot be set here)' : '');
    $('pr-key-wrap').style.display = (p.env_name && !p.oauth) ? '' : 'none';
  }
  $('pr-id')?.addEventListener('change', updateProviderNote);
  $('pr-key-reveal')?.addEventListener('click', () => {
    const inp = $('pr-key'); const btn = $('pr-key-reveal');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    btn.textContent = show ? 'hide' : 'show';
  });
  $('add-provider')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('pr-id').value;
    const key = $('pr-key').value.trim();
    const make_priority = $('pr-priority').checked;
    const btn = $('pr-save');
    try {
      await api('/api/providers/' + encodeURIComponent(id), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, make_priority }) }, btn);
      $('pr-key').value = '';
      toast('Saved', 'ok');
      refreshProviders();
    } catch (err) { toast(err.message, 'bad'); }
  });

  // ─── engagements ──────────────────────────────────────────────────
  async function refreshEngagements() {
    try {
      const r = await api('/api/engagements');
      const tbody = $('eng-rows'); tbody.innerHTML = '';
      if (!r.items || r.items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" class="muted">No engagements yet — create one below.</td></tr>';
      } else {
        for (const it of r.items) {
          const tr = document.createElement('tr');
          const status = it.status || '—';
          const cls = /approved/i.test(status) ? 'ok' : /draft|missing/i.test(status) ? 'warn' : 'bad';
          tr.innerHTML = `
            <td class="mono">${esc(it.slug)}</td>
            <td><span class="pill ${esc(cls)}">${esc(status)}</span></td>
            <td class="row-actions">
              <button class="btn small ghost launch" data-slug="${esc(it.slug)}">Launch CLI</button>
              <button class="btn small ghost view" data-slug="${esc(it.slug)}">RoE</button>
              <button class="btn small ghost del" data-slug="${esc(it.slug)}">Delete</button>
            </td>`;
          tbody.appendChild(tr);
        }
      }
      $('eng-warn').textContent = r.warnings || '';
    } catch (e) { toast('Engagements: ' + e.message, 'bad'); }
  }
  $('eng-rows')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const slug = btn.dataset.slug;
    try {
      if (btn.classList.contains('launch')) { await api('/api/attach', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug }) }, btn); toast('Opened CLI window for ' + slug, 'ok'); }
      else if (btn.classList.contains('view')) { const r = await api('/api/engagements/' + encodeURIComponent(slug) + '/roe'); alert(JSON.stringify(r.roe, null, 2)); }
      else if (btn.classList.contains('del')) {
        if (!confirm('Delete engagement "' + slug + '"? Evidence inside workspace/' + slug + ' is LOST.')) return;
        await api('/api/engagements/' + encodeURIComponent(slug), { method: 'DELETE' }, btn);
        toast('Deleted ' + slug, 'ok'); refreshEngagements();
      }
    } catch (err) { toast(err.message, 'bad'); }
  });
  $('create-eng')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('eng-create');
    try {
      const r = await api('/api/engagements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        slug: $('eng-slug').value.trim(),
        in_scope: $('eng-in').value,
        out_of_scope: $('eng-out').value,
        forbidden_destinations: $('eng-fb').value,
        window_days: Number($('eng-days').value || 7),
      }) }, btn);
      $('eng-slug').value = ''; $('eng-in').value = ''; $('eng-out').value = ''; $('eng-fb').value = '';
      toast('Created engagement ' + r.slug, 'ok');
      refreshEngagements();
    } catch (err) { toast(err.message, 'bad'); }
  });

  // ─── services ─────────────────────────────────────────────────────
  async function refreshServices() {
    try {
      const r = await api('/api/services');
      const tbody = $('svc-rows'); tbody.innerHTML = '';
      if (!r.items || r.items.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="muted">No containers for project <code>' + esc(r.project_label || '?') + '</code>. Click Start all.</td></tr>';
      } else {
        for (const c of r.items) {
          const name = c.Names || c.Name || '';
          const status = (c.Status || '').replace(/^Up /, '');
          const ports = (c.Ports || '').replace(/,/g, ', ');
          const cls = /healthy|running|Up/i.test(c.Status || '') ? 'ok' : /Restarting|Created|starting/i.test(c.Status || '') ? 'warn' : 'bad';
          const tr = document.createElement('tr');
          tr.innerHTML = `
            <td class="mono">${esc(name)}</td>
            <td><span class="pill ${esc(cls)}">${esc(status)}</span></td>
            <td class="mono small">${esc(ports)}</td>
            <td class="row-actions">
              <button class="btn small ghost log-go" data-name="${esc(name)}">Logs</button>
              <button class="btn small ghost restart-svc" data-svc="${esc(name.replace(/^decepticon[-_]/, ''))}">Restart</button>
            </td>`;
          tbody.appendChild(tr);
        }
      }
    } catch (e) { toast('Services: ' + e.message, 'bad'); }
  }
  async function refreshPatches() {
    try {
      const r = await api('/api/patches/status');
      const lines = [
        'patches_dir: ' + r.patches_dir,
        'override_present: ' + r.override_present,
        '',
        ...r.files.map(f => `  ${f.file.padEnd(28)} present=${f.present} size=${f.size}`),
      ];
      $('patch-status').textContent = lines.join('\n');
    } catch (e) { $('patch-status').textContent = 'failed: ' + e.message; }
  }
  $('svc-rows')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    try {
      if (btn.classList.contains('log-go')) { selectTab('logs'); $('log-name').value = btn.dataset.name; $('log-fetch').click(); }
      else if (btn.classList.contains('restart-svc')) { const r = await api('/api/services/restart/' + encodeURIComponent(btn.dataset.svc), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, btn); if (r.code === 0) toast('Restarted', 'ok'); else toast('Restart: exit ' + r.code + ' — ' + (r.stderr.slice(0,200) || 'see server log'), 'bad'); refreshServices(); }
    } catch (err) { toast(err.message, 'bad'); }
  });
  function wireCompose(id, endpoint, ok, body) {
    $(id)?.addEventListener('click', async () => {
      const btn = $(id);
      try {
        const r = await api(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body || '{}' }, btn);
        if (r.code === 0) toast(ok, 'ok'); else toast((ok + ': exit ' + r.code + ' — ' + ((r.stderr || '').slice(0,400) || '(no stderr)')), 'bad');
        refreshServices(); refreshPatches();
      } catch (err) { toast(err.message, 'bad'); }
    });
  }
  wireCompose('svc-up', '/api/services/up', 'Stack started');
  wireCompose('svc-down', '/api/services/down', 'Stack stopped');
  wireCompose('svc-pull', '/api/services/pull', 'Images pulled');
  wireCompose('svc-reset', '/api/services/reset', 'Reset complete');
  $('svc-repair')?.addEventListener('click', async () => {
    const btn = $('svc-repair');
    try {
      const r = await api('/api/services/repair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, btn);
      toast((r.actions && r.actions.length) ? r.actions.join('; ') : 'Nothing to repair', 'ok');
    } catch (e) { toast(e.message, 'bad'); }
  });
  $('run-doctor')?.addEventListener('click', async () => {
    const btn = $('run-doctor');
    $('doctor-out').textContent = 'running…';
    try {
      const r = await api('/api/doctor', {}, btn);
      if (r.missing_binary) { $('doctor-out').textContent = 'decepticon binary is not on this host (' + (r.code) + ')'; return; }
      $('doctor-out').textContent = (r.sections || []).join('\n\n') || 'doctor returned nothing';
    } catch (e) { $('doctor-out').textContent = 'failed: ' + e.message; }
  });

  // ─── settings ─────────────────────────────────────────────────────
  async function refreshSettings() {
    try {
      const e = await api('/api/env');
      $('s-profile').value = e.model_profile || '';
      $('s-language').value = e.language || '';
      $('s-fallback').value = e.fallback_model || '';
      $('s-version').value = e.decepticon_version || '';
      $('s-stack').value = e.stack_name || '';
      $('s-telemetry').checked = /^1|true|yes$/i.test(e.telemetry || '');
      $('s-quantum').value = e.has_quantum_token ? '' : '';
      $('s-quantum').placeholder = e.has_quantum_token ? '(token stored — leave blank to keep)' : 'secret token from onboard';
    } catch (err) { toast('Settings: ' + err.message, 'bad'); }
  }
  $('s-quantum-reveal')?.addEventListener('click', () => {
    const inp = $('s-quantum'); const btn = $('s-quantum-reveal');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    btn.setAttribute('aria-pressed', show ? 'true' : 'false');
    btn.textContent = show ? 'hide' : 'show';
  });
  $('settings')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    const body = {
      DECEPTICON_MODEL_PROFILE: $('s-profile').value,
      DECEPTICON_LANGUAGE: $('s-language').value,
      DECEPTICON_FALLBACK_MODEL: $('s-fallback').value.trim(),
      DECEPTICON_VERSION: $('s-version').value.trim(),
      DECEPTICON_STACK_NAME: $('s-stack').value.trim(),
      DECEPTICON_TELEMETRY: $('s-telemetry').checked ? '1' : '',
      DECEPTICON_CUSTOM_OPENAI_API_URL: $('s-custom-url').value.trim(),
      OLLAMA_HOST: $('s-ollama-host').value.trim(),
    };
    const qk = $('s-quantum').value.trim();
    if (qk) body.DECEPTICON_QUANTUM_API_TOKEN = qk;
    try {
      const r = await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, btn);
      toast('Settings saved (' + (r.updated || []).length + ' keys)', 'ok');
      $('s-quantum').value = '';
      refreshSettings();
    } catch (err) { toast(err.message, 'bad'); }
  });

  // ─── logs ─────────────────────────────────────────────────────────
  $('log-fetch')?.addEventListener('click', async () => {
    const btn = $('log-fetch');
    const name = $('log-name').value.trim();
    const tail = Math.max(1, Math.min(2000, Number($('log-tail').value || 200)));
    if (!name) return toast('Container name required', 'bad');
    $('log-out').textContent = 'loading…';
    try {
      const r = await api('/api/logs/' + encodeURIComponent(name) + '?tail=' + tail, {}, btn);
      if (r.missing) { $('log-out').textContent = 'docker not found on PATH'; return; }
      $('log-out').textContent = (r.stdout + r.stderr) || '(empty)';
    } catch (e) { $('log-out').textContent = 'failed: ' + e.message; }
  });

  // Expose for other scripts.
  window.__desktopRefreshProviders = refreshProviders;
  window.__desktopRefreshEngagements = refreshEngagements;
  window.__desktopSelectTab = selectTab;

  // Initial load.
  refreshProviders();
})();
