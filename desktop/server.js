// Decepticon Desktop — local helper that powers the browser UI.
//
// Binds 127.0.0.1 only. Never talks to the internet itself. All credentials
// stay in ~/.decepticon/.env (mode 0600, ACL-hardened on Windows). Shells out
// to the `decepticon` CLI and `docker compose`.
//
// The UI covers:
//   * multi-provider credential store (Anthropic API, Claude Max OAuth,
//     ChatGPT Pro OAuth, xAI, OpenAI, Gemini, OpenRouter, Ollama, LMStudio,
//     custom OpenAI-compat) — switch which one is active without editing .env
//   * engagement workspaces (create/list/delete — writes roe.json mirroring
//     the launcher's picker; bypass the TUI while keeping the contract)
//   * Docker stack (start/stop/pull/reset/repair/restart one service, tail
//     logs, patch-drift status)
//   * inline chat against the LangGraph-compatible Quantum API (SSE stream,
//     reattach, cancel)
//   * platform-aware CLI launch (PowerShell on Windows, Terminal.app on macOS,
//     gnome-terminal/konsole/xterm on Linux)

'use strict';

const express = require('express');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const net = require('net');
const os = require('os');
const path = require('path');

// ─── paths + constants ────────────────────────────────────────────────────

const HOME = process.env.DECEPTICON_HOME || path.join(os.homedir(), '.decepticon');
const WORKSPACE = path.join(HOME, 'workspace');
const TRUSTED = path.join(HOME, 'trusted');
const ENV_FILE = path.join(HOME, '.env');
const COMPOSE_FILE = path.join(HOME, 'docker-compose.yml');
const OVERRIDE_FILE = path.join(HOME, 'docker-compose.override.yml');
const PATCHES_DIR = path.join(HOME, 'patches');

const BIN_NAME = process.platform === 'win32' ? 'decepticon.exe' : 'decepticon';
const PINNED_BIN = path.join(HOME, 'bin', BIN_NAME);
// Fall back to bare `decepticon` so a brew/apt install on PATH still works.
const DECEPTICON_BIN = fs.existsSync(PINNED_BIN) ? PINNED_BIN : BIN_NAME;

// Compose derives project name from cwd basename. Mirror that so /api/services
// lists the right containers when the user sets DECEPTICON_HOME.
const PROJECT_LABEL = path.basename(HOME).toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'decepticon';

const PORT = Number(process.env.DECEPTICON_DESKTOP_PORT || 8765);
const BIND = '127.0.0.1';

const app = express();

// ─── DNS-rebinding + CSRF middleware ─────────────────────────────────────

const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`,
]);
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`,
]);

app.use((req, res, next) => {
  const host = String(req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    return res.status(421).type('text/plain').send(`Misdirected request: this helper only serves http://127.0.0.1:${PORT}/.`);
  }
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!origin || !ALLOWED_ORIGINS.has(origin)) {
      return res.status(403).type('text/plain').send('Forbidden: Origin header missing or not allowed for mutating requests.');
    }
  }
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:");
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
  next();
});

app.use(express.json({ limit: '128kb' }));
app.use(express.static(path.join(__dirname, 'public'), { etag: false, lastModified: false }));

// ─── helpers ──────────────────────────────────────────────────────────────

function safeLog(label, err) {
  const s = String(err?.stack || err);
  console.error(label, s.replace(/(x-api-key|authorization|sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9]{20,})/gi, '<redacted>'));
}

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      let code = 0;
      let errCode = null;
      if (err) {
        if (err.code === 'ENOENT') { code = 127; errCode = 'ENOENT'; }
        else if (typeof err.code === 'number') code = err.code;
        else code = 1;
      }
      resolve({
        code,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: errCode,
      });
    });
  });
}

function decepticon(args, opts) { return runCmd(DECEPTICON_BIN, args, opts); }
function docker(args, opts = {}) { return runCmd('docker', args, opts); }

// Compose command: include docker-compose.override.yml when present so
// bind-mounts for the 3.0.0 patches are not silently dropped. Pin -p so /api/services
// stays aligned with up/down.
function compose(args, opts = {}) {
  const files = ['-f', COMPOSE_FILE];
  if (fs.existsSync(OVERRIDE_FILE)) files.push('-f', OVERRIDE_FILE);
  return runCmd('docker', ['compose', ...files, '-p', PROJECT_LABEL, ...args], { cwd: HOME, ...opts });
}

// ─── env file I/O (0600 + icacls on Windows) ─────────────────────────────

async function readEnv() {
  try {
    const txt = await fsp.readFile(ENV_FILE, 'utf8');
    const out = {};
    for (const line of txt.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m) out[m[1]] = m[2];
    }
    return { raw: txt, values: out };
  } catch (e) {
    return { raw: '', values: {}, error: e.code === 'ENOENT' ? 'missing' : e.message };
  }
}

async function windowsHardenAcl(p) {
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME || '';
  if (!user) return;
  try {
    await new Promise((resolve) => {
      execFile('icacls.exe', [p, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true }, () => resolve());
    });
  } catch {}
}

async function writeFileSecret(p, data) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, data, { mode: 0o600 });
  await windowsHardenAcl(p);
}

async function writeEnvKey(key, value) {
  const current = await readEnv();
  let raw = current.raw || '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}\\s*=.*$`, 'm');
  if (re.test(raw)) raw = raw.replace(re, line);
  else {
    if (raw && !raw.endsWith('\n')) raw += '\n';
    raw += line + '\n';
  }
  await writeFileSecret(ENV_FILE, raw);
}

async function removeEnvKey(key) {
  const current = await readEnv();
  if (!current.raw) return;
  const re = new RegExp(`^${key}\\s*=.*\\r?\\n?`, 'm');
  const next = current.raw.replace(re, '');
  if (next !== current.raw) await writeFileSecret(ENV_FILE, next);
}

// ─── slug + scope normalisation (mirrors launcher Go logic) ──────────────

// Go slugRe: `^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$`. Total 3-64 chars.
function validSlug(slug) {
  return typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug);
}

function isIPv4Octet(s) {
  if (!/^(0|[1-9]\d{0,2})$/.test(s)) return false;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 && n <= 255;
}

function parseIPv4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (!isIPv4Octet(p)) return null;
    v = (v << 8n) | BigInt(Number(p));
  }
  return v;
}

function ipv4ToString(v) {
  const parts = [];
  for (let i = 3; i >= 0; i--) parts.push(String(Number((v >> BigInt(i * 8)) & 0xffn)));
  return parts.join('.');
}

function parseIPv4Cidr(s) {
  const slash = s.indexOf('/');
  if (slash < 0) return null;
  const addr = s.slice(0, slash);
  const mask = s.slice(slash + 1);
  if (!/^(0|[1-9]\d?)$/.test(mask)) return null;
  const n = Number(mask);
  if (n < 0 || n > 32) return null;
  const a = parseIPv4(addr);
  if (a == null) return null;
  const hostBits = 32 - n;
  const low = hostBits === 32 ? 0n : (a >> BigInt(hostBits)) << BigInt(hostBits);
  const high = low | ((1n << BigInt(hostBits)) - 1n);
  return { low, high, mask: n, version: 4 };
}

function parseIPv6Literal(s) {
  if (!net.isIPv6(s)) return null;
  let full = s;
  if (s.includes('::')) {
    const [left, right] = s.split('::');
    const ls = left ? left.split(':') : [];
    const rs = right ? right.split(':') : [];
    const zeros = Array(8 - ls.length - rs.length).fill('0');
    full = [...ls, ...zeros, ...rs].join(':');
  }
  const parts = full.split(':');
  if (parts.length !== 8) return null;
  let v = 0n;
  for (const p of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
    v = (v << 16n) | BigInt(parseInt(p, 16));
  }
  return v;
}

function ipv6ToString(v) {
  const hex = [];
  for (let i = 7; i >= 0; i--) hex.push(Number((v >> BigInt(i * 16)) & 0xffffn).toString(16));
  // Compress longest zero run (>=2).
  let best = { start: -1, len: 0 }, cur = { start: -1, len: 0 };
  for (let i = 0; i < 8; i++) {
    if (hex[i] === '0') { if (cur.start < 0) cur = { start: i, len: 1 }; else cur.len++; if (cur.len > best.len) best = { ...cur }; }
    else cur = { start: -1, len: 0 };
  }
  if (best.len >= 2) {
    const l = hex.slice(0, best.start).join(':');
    const r = hex.slice(best.start + best.len).join(':');
    return (l || '') + '::' + (r || '');
  }
  return hex.join(':');
}

function parseIPv6Cidr(s) {
  const slash = s.indexOf('/');
  if (slash < 0) return null;
  const addr = s.slice(0, slash);
  const mask = s.slice(slash + 1);
  if (!/^(0|[1-9]\d{0,2})$/.test(mask)) return null;
  const n = Number(mask);
  if (n < 0 || n > 128) return null;
  const a = parseIPv6Literal(addr);
  if (a == null) return null;
  const hostBits = 128 - n;
  const low = hostBits === 128 ? 0n : (a >> BigInt(hostBits)) << BigInt(hostBits);
  const high = low | ((1n << BigInt(hostBits)) - 1n);
  return { low, high, mask: n, version: 6 };
}

function prefixToString(p) {
  if (!p) return '';
  if (p.version === 4) return ipv4ToString(p.low) + '/' + p.mask;
  return ipv6ToString(p.low) + '/' + p.mask;
}

function exclusionNetwork(s) {
  if (!s) return null;
  if (s.includes('/')) {
    if (s.includes(':')) return parseIPv6Cidr(s);
    return parseIPv4Cidr(s);
  }
  if (net.isIPv4(s)) return parseIPv4Cidr(s + '/32');
  if (net.isIPv6(s)) return parseIPv6Cidr(s + '/128');
  return null;
}

function prefixOverlaps(a, b) {
  if (!a || !b) return false;
  if (a.version !== b.version) return false;
  return !(a.high < b.low || b.high < a.low);
}

function domainMatches(pattern, host) {
  const p = String(pattern || '').toLowerCase().replace(/\.+$/, '');
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  if (!p || !h) return false;
  if (!/[*?]/.test(p)) return p === h;
  // Escape regex metacharacters (including * and ?), then rewrite the escaped
  // \* and \? forms back into single-label wildcards matching Go's behaviour.
  const esc = p.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')
               .replace(/\\\*/g, '[^.]+')
               .replace(/\\\?/g, '[^.]');
  try { return new RegExp('^' + esc + '$').test(h); } catch { return false; }
}

// Match Go's normalizeHostname + normalizeScopeTarget behaviour.
function normaliseTarget(raw) {
  let v = String(raw || '').trim();
  if (!v) return '';
  try {
    if (v.includes('://') || v.startsWith('//')) {
      const u = new URL(v.startsWith('//') ? 'http:' + v : v);
      v = u.hostname;
    }
  } catch {}
  // CIDR: parse and canonicalise to the masked network.
  if (v.includes('/')) {
    const p = parseIPv4Cidr(v) || parseIPv6Cidr(v);
    if (p) return prefixToString(p);
    return v.toLowerCase().replace(/\.+$/, '');
  }
  // Strip userinfo.
  const at = v.lastIndexOf('@');
  if (at >= 0) v = v.slice(at + 1);
  // Bracketed IPv6 literal with optional port.
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end >= 0) v = v.slice(1, end);
    else v = v.slice(1);
  } else if (net.isIPv6(v)) {
    // already canonical host
  } else if (net.isIPv4(v)) {
    // bare IPv4 no port
  } else {
    // Hostname possibly with :port (exactly one colon).
    const firstColon = v.indexOf(':');
    const lastColon = v.lastIndexOf(':');
    if (firstColon >= 0 && firstColon === lastColon) v = v.slice(0, firstColon);
  }
  return v.toLowerCase().replace(/\.+$/, '');
}

function validateTarget(raw) {
  const v = normaliseTarget(raw);
  if (!v) return { ok: false, reason: 'empty' };
  if (v.includes('/')) {
    const p = exclusionNetwork(v);
    if (!p) return { ok: false, reason: `invalid CIDR "${raw}"` };
    return { ok: true, value: prefixToString(p) };
  }
  if (net.isIP(v)) return { ok: true, value: v };
  const labels = v.split('.');
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    if (!l) return { ok: false, reason: `empty label in "${raw}"` };
    if (i === 0 && l === '*') continue;
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) return { ok: false, reason: `invalid label "${l}" in "${raw}"` };
  }
  return { ok: true, value: v };
}

function checkExclusions(inScope, outScope) {
  for (const allowed of inScope) {
    for (const denied of outScope) {
      const pa = exclusionNetwork(allowed);
      const pb = exclusionNetwork(denied);
      if (pa && pb) {
        if (prefixOverlaps(pa, pb)) return `in-scope "${allowed}" overlaps out-of-scope "${denied}"`;
      } else if (!pa && !pb) {
        if (domainMatches(denied, allowed) || domainMatches(allowed, denied)) {
          return `in-scope "${allowed}" matches out-of-scope glob "${denied}"`;
        }
      } else if (allowed === denied) {
        return `in-scope "${allowed}" also in out-of-scope`;
      }
    }
  }
  return null;
}

// ─── RoE document ────────────────────────────────────────────────────────

function nowRfc3339(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400 * 1000);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function buildRoeDocument(slug, inScope, outScope, windowDays, forbidden) {
  const start = nowRfc3339(0);
  const end = nowRfc3339(windowDays || 7);
  return {
    engagement_name: slug,
    machine_enforcement: {
      in_scope: inScope,
      out_of_scope: outScope,
      authorized_windows: [{ start, end }],
      ...(forbidden && forbidden.length ? { forbidden_destinations: forbidden } : {}),
      allow_cloud_metadata: false,
      allow_sensitive_tlds: false,
    },
  };
}

// ─── provider catalogue ──────────────────────────────────────────────────

const PROVIDERS = [
  { id: 'anthropic_api',    name: 'Anthropic API',       env: 'ANTHROPIC_API_KEY',                priority: 'anthropic_api',    pattern: /^sk-ant-[A-Za-z0-9_-]{20,}$/, note: 'console.anthropic.com → API keys.' },
  { id: 'claude_max_oauth', name: 'Claude Max / Pro',    env: 'CLAUDE_MAX_ACCESS_TOKEN',          priority: 'claude_max_oauth', oauth: true,                             note: 'Run `decepticon onboard --reset` in a terminal and pick Claude Max/Pro; token is copied here.' },
  { id: 'chatgpt_pro',      name: 'ChatGPT Pro / Plus',  env: 'CHATGPT_ACCESS_TOKEN',             priority: 'chatgpt_pro',      oauth: true,                             note: 'Run `decepticon onboard --reset` in a terminal and pick ChatGPT Pro/Plus.' },
  { id: 'xai_super',        name: 'xAI SuperGrok',       env: 'XAI_ACCESS_TOKEN',                 priority: 'xai_super',        oauth: true,                             note: 'Run `decepticon onboard --reset` in a terminal and pick xAI SuperGrok.' },
  { id: 'openai_api',       name: 'OpenAI API',          env: 'OPENAI_API_KEY',                   priority: 'openai_api',       pattern: /^sk-(proj-)?[A-Za-z0-9_-]{20,}$/, note: 'platform.openai.com → API keys.' },
  { id: 'google_gemini',    name: 'Google Gemini',       env: 'GEMINI_API_KEY',                   priority: 'google_gemini',    pattern: /^[A-Za-z0-9_-]{30,}$/,        note: 'ai.google.dev — AI Studio key.' },
  { id: 'openrouter',       name: 'OpenRouter',          env: 'OPENROUTER_API_KEY',               priority: 'openrouter',       pattern: /^sk-or-[A-Za-z0-9_-]{20,}$/,  note: 'openrouter.ai/keys — one key for many models.' },
  { id: 'ollama_local',     name: 'Ollama (local)',      env: null,                               priority: 'ollama_local',                                              note: 'Runs against the Ollama daemon on this machine; no key.' },
  { id: 'ollama_cloud',     name: 'Ollama Cloud',        env: 'OLLAMA_CLOUD_API_KEY',             priority: 'ollama_cloud',     pattern: /^[A-Za-z0-9_.-]{20,}$/,       note: 'ollama.com → API keys.' },
  { id: 'lmstudio',         name: 'LMStudio (local)',    env: null,                               priority: 'lmstudio',                                                  note: 'Exposes the OpenAI-compat API at http://localhost:1234 — no key.' },
  { id: 'custom_openai',    name: 'Custom OpenAI-compat',env: 'DECEPTICON_CUSTOM_OPENAI_API_KEY', priority: 'custom_openai',    pattern: /^.{4,}$/,                     note: 'For llama.cpp / vLLM / LocalAI. Also set DECEPTICON_CUSTOM_OPENAI_API_URL.' },
];

function maskSecret(s) {
  if (!s) return '';
  if (s.length <= 12) return '****' + s.slice(-2);
  return s.slice(0, 6) + '…' + s.slice(-4);
}

// ─── health / doctor ─────────────────────────────────────────────────────

async function readQuantumConfig(envValues) {
  const env = envValues || ((await readEnv()).values || {});
  let token = (env.DECEPTICON_QUANTUM_API_TOKEN || '').trim();
  if (!token && env.DECEPTICON_QUANTUM_API_TOKEN_FILE) {
    try { token = (await fsp.readFile(env.DECEPTICON_QUANTUM_API_TOKEN_FILE, 'utf8')).trim(); } catch {}
  }
  if (!token) token = (env.LANGGRAPH_API_KEY || env.QUANTUM_AGENT_API_KEY || '').trim();
  const base = (env.DECEPTICON_API_URL || process.env.DECEPTICON_API_URL || 'http://127.0.0.1:2024').replace(/\/$/, '');
  return { base, token };
}

async function quantumFetch(pathAndQuery, init = {}) {
  const { base, token } = await readQuantumConfig();
  const headers = new Headers(init.headers || {});
  if (token) headers.set('x-api-key', token);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(base + pathAndQuery, { ...init, headers });
}

app.get('/api/health', async (_req, res) => {
  const binExists = fs.existsSync(DECEPTICON_BIN) || DECEPTICON_BIN === BIN_NAME;
  const envExists = fs.existsSync(ENV_FILE);
  const envV = (await readEnv()).values || {};
  let langgraphReachable = false;
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 900);
    const { base } = await readQuantumConfig(envV);
    const r = await fetch(base + '/ok', { signal: c.signal });
    clearTimeout(t);
    langgraphReachable = r.ok;
  } catch {}
  const { token } = await readQuantumConfig(envV);
  res.json({
    ok: true,
    decepticon_home: HOME,
    decepticon_bin: DECEPTICON_BIN,
    bin_exists: binExists,
    env_exists: envExists,
    port: PORT,
    node: process.version,
    platform: process.platform,
    project_label: PROJECT_LABEL,
    langgraph_reachable: langgraphReachable,
    has_quantum_token: Boolean(token),
  });
});

app.get('/api/doctor', async (_req, res) => {
  const r = await decepticon(['doctor']);
  const scrub = (s) => String(s || '')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***')
    .replace(/sk-[A-Za-z0-9]{20,}/g, 'sk-***')
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/([A-Z_]*API_KEY[A-Z_]*\s*[:=]\s*)\S+/g, '$1***')
    .replace(/([A-Z_]*TOKEN[A-Z_]*\s*[:=]\s*)\S+/g, '$1***');
  const out = scrub(r.stdout);
  const err = scrub(r.stderr);
  const sections = (out + '\n' + err).split(/\r?\n\r?\n/).map(s => s.trim()).filter(Boolean);
  res.json({ code: r.code, sections, missing_binary: r.error === 'ENOENT' });
});

// ─── env / providers ─────────────────────────────────────────────────────

app.get('/api/env', async (_req, res) => {
  const env = await readEnv();
  const values = env.values || {};
  res.json({
    missing: env.error === 'missing',
    model_profile: values.DECEPTICON_MODEL_PROFILE || '',
    fallback_model: values.DECEPTICON_FALLBACK_MODEL || '',
    auth_priority: values.DECEPTICON_AUTH_PRIORITY || '',
    language: values.DECEPTICON_LANGUAGE || '',
    stack_name: values.DECEPTICON_STACK_NAME || '',
    decepticon_version: values.DECEPTICON_VERSION || '',
    telemetry: values.DECEPTICON_TELEMETRY || '',
    has_quantum_token: Boolean((values.DECEPTICON_QUANTUM_API_TOKEN || values.LANGGRAPH_API_KEY || values.QUANTUM_AGENT_API_KEY || '').trim()),
  });
});

app.get('/api/providers', async (_req, res) => {
  const env = (await readEnv()).values || {};
  res.json({
    active_priority: env.DECEPTICON_AUTH_PRIORITY || '',
    providers: PROVIDERS.map(p => ({
      id: p.id,
      name: p.name,
      note: p.note,
      oauth: Boolean(p.oauth),
      env_name: p.env || null,
      priority_value: p.priority,
      stored: p.env ? Boolean(env[p.env]) : true,
      preview: p.env && env[p.env] ? maskSecret(env[p.env]) : '',
      active: (env.DECEPTICON_AUTH_PRIORITY || '') === p.priority,
    })),
  });
});

app.post('/api/providers/:id', async (req, res) => {
  const p = PROVIDERS.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'unknown provider' });
  const body = req.body || {};
  const key = String(body.key || '').trim();
  if (p.env) {
    if (!p.pattern) return res.status(400).json({ error: `${p.name} does not take an API key here; run \`decepticon onboard --reset\` to bind an OAuth token` });
    if (!p.pattern.test(key)) return res.status(400).json({ error: `key for ${p.name} does not match the expected format` });
    try { await writeEnvKey(p.env, key); } catch (e) { safeLog('writeEnvKey:', e); return res.status(500).json({ error: 'failed to write .env (check permissions)' }); }
  } else if (key) {
    return res.status(400).json({ error: `${p.name} does not need an API key — remove the key and set make_priority to activate` });
  }
  if (body.make_priority === true) {
    try { await writeEnvKey('DECEPTICON_AUTH_PRIORITY', p.priority); } catch (e) { safeLog('priority write:', e); return res.status(500).json({ error: 'failed to update auth priority' }); }
  }
  res.json({ ok: true });
});

app.delete('/api/providers/:id', async (req, res) => {
  const p = PROVIDERS.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'unknown provider' });
  if (p.env) await removeEnvKey(p.env);
  const env = (await readEnv()).values || {};
  if ((env.DECEPTICON_AUTH_PRIORITY || '') === p.priority) await removeEnvKey('DECEPTICON_AUTH_PRIORITY');
  res.json({ ok: true });
});

app.post('/api/settings', async (req, res) => {
  const allowed = new Set([
    'DECEPTICON_MODEL_PROFILE', 'DECEPTICON_FALLBACK_MODEL', 'DECEPTICON_AUTH_PRIORITY',
    'DECEPTICON_LANGUAGE', 'DECEPTICON_STACK_NAME', 'DECEPTICON_VERSION',
    'DECEPTICON_TELEMETRY', 'DECEPTICON_QUANTUM_API_TOKEN', 'DECEPTICON_API_URL',
    'DECEPTICON_CUSTOM_OPENAI_API_URL', 'OLLAMA_HOST',
  ]);
  const body = req.body || {};
  const updated = [];
  for (const [k, v] of Object.entries(body)) {
    if (!allowed.has(k)) continue;
    if (v === null || v === '') { await removeEnvKey(k); updated.push(k); continue; }
    if (!/^[A-Za-z0-9_./:@ +-]{1,256}$/.test(String(v))) return res.status(400).json({ error: `bad value for ${k}` });
    try { await writeEnvKey(k, String(v)); updated.push(k); }
    catch (e) { safeLog('settings:', e); return res.status(500).json({ error: `failed to write ${k}` }); }
  }
  res.json({ ok: true, updated });
});

// ─── engagements ─────────────────────────────────────────────────────────

app.get('/api/engagements', async (_req, res) => {
  const r = await decepticon(['engagements']);
  if (r.error === 'ENOENT') return res.status(503).json({ error: `decepticon binary not found at ${DECEPTICON_BIN}`, items: [] });
  const raw = (r.stdout || '') + (r.stderr || '');
  const items = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    .map(line => { const m = line.match(/^(\S+)\s+(.+)$/); return m ? { slug: m[1], status: m[2].trim() } : { slug: line, status: '' }; })
    .filter(it => validSlug(it.slug));
  res.json({ code: r.code, items, warnings: r.code !== 0 ? r.stderr.slice(0, 2000) : '' });
});

app.post('/api/engagements', async (req, res) => {
  const body = req.body || {};
  const slug = String(body.slug || '').trim();
  if (!validSlug(slug)) return res.status(400).json({ error: 'slug must be 3–64 chars of [a-z0-9-], starting and ending with an alphanumeric' });
  const split = (s) => String(s || '').split(/[\s,]+/).filter(Boolean);
  const inRaw = split(body.in_scope);
  const outRaw = split(body.out_of_scope);
  const fbRaw = split(body.forbidden_destinations);
  const inScope = [], outScope = [], forbidden = [];
  for (const [src, dst, label] of [[inRaw, inScope, 'in_scope'], [outRaw, outScope, 'out_of_scope'], [fbRaw, forbidden, 'forbidden_destinations']]) {
    for (const t of src) {
      const v = validateTarget(t);
      if (!v.ok) return res.status(400).json({ error: `${label}: ${v.reason}` });
      if (!dst.includes(v.value)) dst.push(v.value);
    }
  }
  if (inScope.length === 0) return res.status(400).json({ error: 'in_scope is required (at least one target)' });
  const conflict = checkExclusions(inScope, outScope);
  if (conflict) return res.status(400).json({ error: `scope conflict: ${conflict}` });
  const windowDays = Math.max(1, Math.min(365, Number(body.window_days || 7)));
  const doc = buildRoeDocument(slug, inScope, outScope, windowDays, forbidden);
  const raw = JSON.stringify(doc, null, 2) + '\n';
  const workspacePath = path.join(WORKSPACE, slug, 'plan', 'roe.json');
  const trustedPath = path.join(TRUSTED, slug, 'roe.json');
  if (fs.existsSync(workspacePath) || fs.existsSync(trustedPath)) {
    return res.status(409).json({ error: `engagement "${slug}" already exists — pick another slug or delete it first` });
  }
  try {
    await writeFileSecret(workspacePath, raw);
    await writeFileSecret(trustedPath, raw);
  } catch (e) {
    safeLog('write roe:', e);
    try { await fsp.rm(path.join(WORKSPACE, slug), { recursive: true, force: true }); } catch {}
    try { await fsp.rm(path.join(TRUSTED, slug), { recursive: true, force: true }); } catch {}
    return res.status(500).json({ error: 'failed to write roe.json (check disk permissions)' });
  }
  res.json({ ok: true, slug, roe_path: workspacePath, in_scope: inScope, out_of_scope: outScope });
});

app.delete('/api/engagements/:slug', async (req, res) => {
  const slug = String(req.params.slug || '');
  if (!validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  try {
    await fsp.rm(path.join(WORKSPACE, slug), { recursive: true, force: true });
    await fsp.rm(path.join(TRUSTED, slug), { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) { safeLog('delete:', e); res.status(500).json({ error: String(e?.message || e) }); }
});

app.get('/api/engagements/:slug/roe', async (req, res) => {
  const slug = String(req.params.slug || '');
  if (!validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  try {
    const raw = await fsp.readFile(path.join(WORKSPACE, slug, 'plan', 'roe.json'), 'utf8');
    res.json({ ok: true, roe: JSON.parse(raw) });
  } catch (e) { res.status(404).json({ error: 'no roe.json for this slug' }); }
});

// ─── services ────────────────────────────────────────────────────────────

app.get('/api/services', async (_req, res) => {
  const r = await docker(['ps', '-a', '--format', '{{json .}}', '--filter', `label=com.docker.compose.project=${PROJECT_LABEL}`]);
  if (r.error === 'ENOENT') return res.status(503).json({ error: 'docker not found on PATH', items: [] });
  const items = r.stdout.split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  res.json({ items, project_label: PROJECT_LABEL, code: r.code });
});

app.post('/api/services/up', async (_req, res) => { res.json(await compose(['up', '-d', '--remove-orphans'])); });
app.post('/api/services/down', async (_req, res) => { res.json(await compose(['down', '--remove-orphans'])); });
app.post('/api/services/pull', async (_req, res) => { res.json(await compose(['pull'])); });
app.post('/api/services/reset', async (req, res) => {
  const vol = Boolean((req.body || {}).volumes);
  res.json(await compose(vol ? ['down', '-v', '--remove-orphans'] : ['down', '--remove-orphans']));
});
app.post('/api/services/restart/:svc', async (req, res) => {
  const svc = String(req.params.svc || '');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(svc)) return res.status(400).json({ error: 'bad service name' });
  res.json(await compose(['restart', svc]));
});
app.post('/api/services/repair', async (_req, res) => {
  const actions = [];
  const candidates = [
    path.join(HOME, 'containers', 'openshell', 'gateway.docker.toml'),
  ];
  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (st.isDirectory() && fs.readdirSync(p).length === 0) {
        fs.rmdirSync(p);
        actions.push(`removed empty directory where a file was expected: ${p}`);
      }
    } catch {}
  }
  res.json({ ok: true, actions });
});

app.get('/api/patches/status', async (_req, res) => {
  const files = ['claude_code_handler.py', 'http_client.py', 'oauth_token_store.py'];
  const report = [];
  for (const f of files) {
    const p = path.join(PATCHES_DIR, f);
    const have = fs.existsSync(p);
    const size = have ? (await fsp.stat(p)).size : 0;
    report.push({ file: f, present: have, size });
  }
  res.json({ patches_dir: PATCHES_DIR, files: report, override_present: fs.existsSync(OVERRIDE_FILE) });
});

app.get('/api/logs/:container', async (req, res) => {
  const name = String(req.params.container || '');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) return res.status(400).json({ error: 'bad name' });
  const tail = Math.max(1, Math.min(2000, Number(req.query.tail || 200)));
  const r = await docker(['logs', '--tail', String(tail), name]);
  res.json({ code: r.code, stdout: r.stdout, stderr: r.stderr, missing: r.error === 'ENOENT' });
});

// ─── CLI launch (platform-aware) + command passthrough ───────────────────

app.post('/api/attach', async (req, res) => {
  const slug = String((req.body || {}).slug || '');
  if (!validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  const roe = path.join(WORKSPACE, slug, 'plan', 'roe.json');
  if (!fs.existsSync(roe)) return res.status(404).json({ error: `engagement "${slug}" not found` });
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('powershell.exe', ['-NoExit', '-Command', `& '${DECEPTICON_BIN}' attach ${slug}`], { detached: true, stdio: 'ignore' });
    } else if (process.platform === 'darwin') {
      const sh = `'${DECEPTICON_BIN}' attach ${slug}`;
      const applescript = `tell application "Terminal" to do script ${JSON.stringify(sh)}`;
      child = spawn('osascript', ['-e', applescript], { detached: true, stdio: 'ignore' });
    } else {
      const candidates = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'];
      let opened = null;
      for (const t of candidates) {
        try { opened = spawn(t, ['-e', `${DECEPTICON_BIN} attach ${slug}`], { detached: true, stdio: 'ignore' }); if (opened.pid) break; } catch {}
      }
      if (!opened || !opened.pid) return res.status(501).json({ error: `no supported terminal emulator found on this host; run \`decepticon attach ${slug}\` yourself` });
      child = opened;
    }
    if (child) {
      child.on('error', (e) => safeLog('attach spawn:', e));
      child.unref();
    }
    res.json({ ok: true });
  } catch (e) { safeLog('attach:', e); res.status(500).json({ error: String(e?.message || e) }); }
});

const SAFE_CMDS = new Set(['status', 'doctor', 'version', 'kg-health']);
app.post('/api/cmd/:cmd', async (req, res) => {
  const cmd = String(req.params.cmd || '');
  if (!SAFE_CMDS.has(cmd)) return res.status(404).json({ error: 'command not exposed here' });
  res.json(await decepticon([cmd]));
});

// ─── chat (LangGraph-compatible SSE) ─────────────────────────────────────

app.get('/api/chat/config', async (_req, res) => {
  const env = (await readEnv()).values || {};
  const { base, token } = await readQuantumConfig(env);
  res.json({ base, has_token: Boolean(token), default_assistant: env.DECEPTICON_MCP_SERVER__ASSISTANT || 'decepticon' });
});

app.post('/api/chat/thread', async (req, res) => {
  const slug = String((req.body || {}).slug || '');
  if (!validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  const workspace_path = path.join(WORKSPACE, slug);
  if (!fs.existsSync(path.join(workspace_path, 'plan', 'roe.json'))) return res.status(404).json({ error: 'engagement not found — create it first' });
  const r = await quantumFetch('/threads', { method: 'POST', body: JSON.stringify({ metadata: { engagement_name: slug, workspace_path, assistantId: 'decepticon' } }) });
  if (!r.ok) return res.status(r.status).json({ error: `create thread failed: HTTP ${r.status}` });
  const j = await r.json();
  res.json({ thread_id: j.thread_id });
});

app.get('/api/chat/threads', async (req, res) => {
  const slug = String(req.query.slug || '');
  if (slug && !validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  const body = { limit: 50, sort_by: 'updated_at', sort_order: 'desc', ...(slug ? { metadata: { engagement_name: slug } } : {}) };
  const r = await quantumFetch('/threads/search', { method: 'POST', body: JSON.stringify(body) });
  if (!r.ok) return res.status(r.status).json({ error: `search failed: HTTP ${r.status}` });
  const items = (await r.json()).map(t => ({ thread_id: t.thread_id, engagement_name: t.metadata?.engagement_name, status: t.status, updated_at: t.updated_at }));
  res.json({ items });
});

app.get('/api/chat/state', async (req, res) => {
  const tid = String(req.query.thread_id || '');
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(tid)) return res.status(400).json({ error: 'bad thread_id' });
  const r = await quantumFetch(`/threads/${tid}/state`);
  if (!r.ok) return res.status(r.status).json({ error: `state failed: HTTP ${r.status}` });
  const s = await r.json();
  res.json({ messages: s.values?.messages || [], status: s.status });
});

app.post('/api/chat/cancel', async (req, res) => {
  const { thread_id, run_id } = req.body || {};
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(thread_id || '') || !/^[a-zA-Z0-9-]{8,64}$/.test(run_id || '')) return res.status(400).json({ error: 'bad thread_id or run_id' });
  const r = await quantumFetch(`/threads/${thread_id}/runs/${run_id}/cancel?wait=1`, { method: 'POST', body: '{}' });
  if (r.status === 200 || r.status === 204) return res.json({ ok: true, confirmed: true });
  if (r.status === 202) return res.json({ ok: true, confirmed: false, note: 'cancellation accepted but termination unconfirmed' });
  res.status(r.status).json({ error: `cancel failed: HTTP ${r.status}` });
});

app.post('/api/chat/stream', async (req, res) => {
  const thread_id = String(req.query.thread_id || '');
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(thread_id)) return res.status(400).type('text/plain').end('bad thread_id');
  const { message, assistant } = req.body || {};
  if (!message || typeof message !== 'string') return res.status(400).type('text/plain').end('message required');
  const envValues = (await readEnv()).values || {};
  // Preflight: need some LLM credential + Quantum token + a live stack.
  const hasAnyLlmKey = PROVIDERS.some(p => p.env && envValues[p.env]);
  if (!hasAnyLlmKey) return res.status(503).json({ code: 'no_model_key', error: 'No LLM credentials configured — add one on the Providers tab' });
  const { base, token } = await readQuantumConfig(envValues);
  if (!token) return res.status(503).json({ code: 'no_token', error: 'DECEPTICON_QUANTUM_API_TOKEN not set in ~/.decepticon/.env' });
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 900);
    const probe = await fetch(base + '/ok', { signal: c.signal });
    clearTimeout(t);
    if (!probe.ok) throw new Error('upstream not ok');
  } catch {
    return res.status(503).json({ code: 'stack_down', error: 'LangGraph not reachable — start the stack from Services' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const body = JSON.stringify({
    assistant_id: assistant || 'decepticon',
    input: { messages: [{ role: 'user', content: message }] },
    stream_mode: ['values', 'updates', 'messages', 'custom'],
    multitask_strategy: 'enqueue',
  });
  let up;
  try {
    up = await fetch(`${base}/threads/${thread_id}/runs/stream`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-api-key': token } });
  } catch (e) {
    safeLog('stream upstream fetch:', e);
    res.write(`event: error\ndata: ${JSON.stringify({ code: 'upstream_closed' })}\n\n`);
    return res.end();
  }
  if (!up.ok) {
    res.write(`event: error\ndata: ${JSON.stringify({ code: up.status === 401 ? 'bad_token' : 'upstream_http', status: up.status })}\n\n`);
    return res.end();
  }
  const reader = up.body.getReader();
  req.on('close', () => { try { reader.cancel(); } catch {} });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch (e) {
    safeLog('stream pipe:', e);
    res.write(`event: error\ndata: ${JSON.stringify({ code: 'upstream_closed', thread_id })}\n\n`);
  }
  res.end();
});

// ─── start ────────────────────────────────────────────────────────────────

// Guard so `require('../server.js')` in tests does not bind the port.
if (require.main !== module) {
  module.exports = {
    normaliseTarget, validateTarget, validSlug, checkExclusions, buildRoeDocument,
    exclusionNetwork, prefixOverlaps, prefixToString, domainMatches, maskSecret, PROVIDERS,
  };
  return;
}

const server = app.listen(PORT, BIND, () => {
  const url = `http://${BIND}:${PORT}/`;
  console.log(`\nDecepticon Desktop listening at ${url}`);
  console.log(`decepticon home:  ${HOME}`);
  console.log(`decepticon bin:   ${DECEPTICON_BIN} (exists=${fs.existsSync(DECEPTICON_BIN) || DECEPTICON_BIN === BIN_NAME})`);
  console.log(`project label:    ${PROJECT_LABEL}`);
  console.log(`compose override: ${fs.existsSync(OVERRIDE_FILE) ? 'yes' : 'no'}\n`);
  console.log('Press Ctrl+C to stop.\n');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\nERROR: port ${PORT} is already in use on ${BIND}.`);
    console.error('Close the other Decepticon Desktop window (its tab will say http://127.0.0.1:' + PORT + '/).');
    console.error('Or set DECEPTICON_DESKTOP_PORT=<other-port> and relaunch.\n');
    process.exitCode = 1;
  } else { safeLog('server error:', e); process.exitCode = 1; }
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (r) => safeLog('unhandledRejection:', r));
process.on('uncaughtException', (e) => safeLog('uncaughtException:', e));
