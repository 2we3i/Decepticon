// Decepticon Desktop — Chat tab. Streams from /api/chat/stream (SSE) and
// renders LangGraph stream_mode events (values, updates, messages, custom,
// metadata, error). Never uses EventSource because we POST a message body.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const toast = window.__desktopToast || ((m) => console.log(m));
  const api = window.__desktopApi || (async (p, o) => (await fetch(p, o)).json());

  let currentRunId = null;
  let currentReader = null;

  function appendTurn(role, text, extraClass) {
    const div = document.createElement('div');
    div.className = 'turn ' + role + (extraClass ? ' ' + extraClass : '');
    if (text != null) div.textContent = text;
    $('chat-transcript').appendChild(div);
    $('chat-transcript').scrollTop = $('chat-transcript').scrollHeight;
    return div;
  }

  async function refresh() {
    let cfg = {}, h = {};
    try { cfg = await (await fetch('/api/chat/config')).json(); } catch {}
    try { h = await (await fetch('/api/health')).json(); } catch {}
    const reasons = [];
    if (!h.langgraph_reachable) reasons.push('LangGraph not reachable — start the stack on Services');
    if (!cfg.has_token) reasons.push('Quantum API token missing — add it on Settings');
    const host = $('chat-preflight');
    host.innerHTML = '';
    if (reasons.length === 0) {
      const ok = document.createElement('span'); ok.className = 'pill ok'; ok.textContent = 'ready · ' + (cfg.base || ''); host.appendChild(ok);
    } else {
      for (const r of reasons) { const b = document.createElement('span'); b.className = 'pill bad'; b.textContent = r; host.appendChild(b); }
    }
    $('chat-send').disabled = reasons.length > 0;
    if (cfg.default_assistant && !$('chat-assistant').value) $('chat-assistant').value = cfg.default_assistant;
    // Populate engagement select.
    try {
      const e = await (await fetch('/api/engagements')).json();
      const sel = $('chat-eng');
      const cur = sel.value;
      sel.innerHTML = '';
      for (const it of (e.items || [])) {
        const opt = document.createElement('option'); opt.value = it.slug; opt.textContent = it.slug + ' · ' + (it.status || '');
        sel.appendChild(opt);
      }
      if (cur && (e.items || []).some(x => x.slug === cur)) sel.value = cur;
      await refreshThreads();
    } catch {}
  }

  async function refreshThreads() {
    const slug = $('chat-eng').value;
    if (!slug) return;
    try {
      const r = await (await fetch('/api/chat/threads?slug=' + encodeURIComponent(slug))).json();
      const sel = $('chat-thread');
      sel.innerHTML = '<option value="">(new thread)</option>';
      for (const t of (r.items || [])) {
        const opt = document.createElement('option'); opt.value = t.thread_id; opt.textContent = t.thread_id.slice(0, 8) + ' · ' + (t.status || '') + ' · ' + (t.updated_at || '');
        sel.appendChild(opt);
      }
    } catch {}
  }

  async function ensureThread() {
    let tid = $('chat-thread').value;
    if (tid) return tid;
    const slug = $('chat-eng').value;
    if (!slug) throw new Error('Pick an engagement first');
    const r = await fetch('/api/chat/thread', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slug }) });
    if (!r.ok) throw new Error((await r.json()).error || 'thread create failed');
    tid = (await r.json()).thread_id;
    await refreshThreads();
    $('chat-thread').value = tid;
    return tid;
  }

  async function send() {
    const message = $('chat-input').value.trim();
    if (!message) return;
    let tid;
    try { tid = await ensureThread(); } catch (e) { toast(e.message, 'bad'); return; }
    appendTurn('user', message);
    $('chat-input').value = '';
    const assistantDiv = appendTurn('assistant', 'streaming…');
    let assistantText = '';
    $('chat-cancel').disabled = false;
    $('chat-send').disabled = true;
    $('chat-runid').textContent = '';

    let resp;
    try {
      resp = await fetch('/api/chat/stream?thread_id=' + encodeURIComponent(tid), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, assistant: $('chat-assistant').value || 'decepticon' }),
      });
    } catch (e) { appendTurn('error', 'network error: ' + e.message); $('chat-send').disabled = false; $('chat-cancel').disabled = true; return; }
    if (!resp.ok) {
      try { const j = await resp.json(); appendTurn('error', '[' + (j.code || resp.status) + '] ' + (j.error || resp.statusText)); }
      catch { appendTurn('error', 'HTTP ' + resp.status); }
      $('chat-send').disabled = false; $('chat-cancel').disabled = true; return;
    }
    currentReader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { value, done } = await currentReader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const lines = frame.split('\n');
          const ev = (lines.find(l => l.startsWith('event:')) || '').slice(6).trim();
          const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
          if (!ev) continue;
          let payload; try { payload = JSON.parse(data); } catch { payload = data; }
          if (ev === 'metadata' || ev === 'run') {
            currentRunId = payload?.run_id || payload;
            if (currentRunId) $('chat-runid').textContent = 'run ' + String(currentRunId).slice(0, 8);
          } else if (ev === 'messages' || ev === 'messages/partial') {
            const chunk = Array.isArray(payload) ? payload[0] : payload;
            let delta = '';
            if (typeof chunk === 'string') delta = chunk;
            else if (chunk && typeof chunk.content === 'string') delta = chunk.content;
            else if (chunk && Array.isArray(chunk.content)) delta = chunk.content.map(c => c?.text || '').join('');
            if (delta) { assistantText += delta; assistantDiv.textContent = assistantText; $('chat-transcript').scrollTop = $('chat-transcript').scrollHeight; }
          } else if (ev === 'updates') {
            for (const [node, val] of Object.entries(payload || {})) {
              const calls = (val?.messages || []).flatMap(m => m.tool_calls || []);
              for (const tc of calls) appendTurn('tool', node + ' → ' + tc.name + '(' + JSON.stringify(tc.args).slice(0, 160) + ')');
            }
          } else if (ev === 'custom') {
            appendTurn('custom', typeof payload === 'string' ? payload : JSON.stringify(payload).slice(0, 240));
          } else if (ev === 'error') {
            appendTurn('error', '[' + ((payload && payload.code) || 'error') + '] ' + JSON.stringify(payload));
          }
        }
      }
    } catch (e) { appendTurn('error', 'stream broke: ' + e.message); }
    finally {
      $('chat-cancel').disabled = true;
      $('chat-send').disabled = false;
      currentReader = null;
    }
  }

  async function cancel() {
    if (currentReader) { try { await currentReader.cancel(); } catch {} }
    const tid = $('chat-thread').value;
    if (tid && currentRunId) {
      try { await fetch('/api/chat/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ thread_id: tid, run_id: currentRunId }) }); }
      catch {}
    }
    currentRunId = null;
  }

  async function reattach() {
    const tid = $('chat-thread').value;
    if (!tid) return toast('Pick an existing thread first', 'bad');
    try {
      const r = await (await fetch('/api/chat/state?thread_id=' + encodeURIComponent(tid))).json();
      if (r.error) return toast(r.error, 'bad');
      $('chat-transcript').innerHTML = '';
      for (const m of (r.messages || [])) {
        const role = m.type === 'ai' ? 'assistant' : m.type === 'tool' ? 'tool' : 'user';
        let content = m.content;
        if (Array.isArray(content)) content = content.map(c => c?.text || JSON.stringify(c)).join('\n');
        appendTurn(role, String(content || ''));
      }
      toast('Reattached thread · status=' + r.status, 'ok');
    } catch (e) { toast('Reattach failed: ' + e.message, 'bad'); }
  }

  $('chat-send')?.addEventListener('click', send);
  $('chat-cancel')?.addEventListener('click', cancel);
  $('chat-reattach')?.addEventListener('click', reattach);
  $('chat-eng')?.addEventListener('change', refreshThreads);
  $('chat-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!$('chat-send').disabled) send(); }
  });

  window.__chatRefresh = refresh;
})();
