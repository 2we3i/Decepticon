// Decepticon Desktop — tiny local helper that powers the browser UI.
//
// The UI is static HTML/JS that runs in the user's default browser (opened by
// launch.ps1). This Node server exposes a handful of HTTP endpoints against
// the user's installed `decepticon` CLI and Docker stack so the UI can:
//
//   * read / update the Anthropic API key in ~/.decepticon/.env
//   * list, create and open engagement workspaces (writes roe.json directly,
//     mirroring what the launcher's picker does — but without TUI)
//   * start / stop / inspect the Decepticon compose stack
//   * tail container logs
//   * launch the interactive Red-agent CLI for a chosen engagement in a
//     new PowerShell window
//
// Everything is local-only (binds on 127.0.0.1) and never talks to the
// internet itself. The Anthropic API key is stored exactly where `decepticon
// onboard` writes it (~/.decepticon/.env), readable only by the user.

'use strict';

const express = require('express');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const HOME = process.env.DECEPTICON_HOME || path.join(os.homedir(), '.decepticon');
const WORKSPACE = path.join(HOME, 'workspace');
const TRUSTED = path.join(HOME, 'trusted');
const ENV_FILE = path.join(HOME, '.env');
const COMPOSE_FILE = path.join(HOME, 'docker-compose.yml');
const DECEPTICON_BIN = path.join(HOME, 'bin', process.platform === 'win32' ? 'decepticon.exe' : 'decepticon');

const PORT = Number(process.env.DECEPTICON_DESKTOP_PORT || 8765);
const BIND = '127.0.0.1';

const app = express();

// DNS-rebinding defense: require Host header to match 127.0.0.1/localhost:PORT
// and (for state-changing methods) Origin to match the same. Loopback binding
// alone is NOT enough — an attacker page with a rebound A record can hit us
// same-origin once DNS flips to 127.0.0.1.
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
]);
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  `http://[::1]:${PORT}`,
]);
app.use((req, res, next) => {
  const host = String(req.headers.host || '');
  if (!ALLOWED_HOSTS.has(host.toLowerCase())) {
    return res.status(421).type('text/plain').send('Misdirected request: this helper only serves http://127.0.0.1:' + PORT + '/.');
  }
  // Mutating methods also require an allowlisted Origin (blocks rebinding +
  // cross-origin POST/DELETE from any other site while the helper is up).
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    const origin = String(req.headers.origin || '');
    if (!origin || !ALLOWED_ORIGINS.has(origin.toLowerCase())) {
      return res.status(403).type('text/plain').send('Forbidden: Origin header missing or not allowed for mutating requests.');
    }
  }
  // Defense in depth: no cache, deny framing.
  res.set('X-Frame-Options', 'DENY');
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '128kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── helpers ──────────────────────────────────────────────────────────────

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      resolve({
        code: err ? (err.code ?? 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function decepticon(args) {
  return runCmd(DECEPTICON_BIN, args);
}

function docker(args, opts = {}) {
  return runCmd('docker', args, opts);
}

function compose(args, opts = {}) {
  return runCmd('docker', ['compose', '-f', COMPOSE_FILE, ...args], { cwd: HOME, ...opts });
}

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

async function writeEnvKey(key, value) {
  const current = await readEnv();
  let raw = current.raw || '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}\\s*=.*$`, 'm');
  if (re.test(raw)) {
    raw = raw.replace(re, line);
  } else {
    if (raw && !raw.endsWith('\n')) raw += '\n';
    raw += line + '\n';
  }
  await fsp.mkdir(path.dirname(ENV_FILE), { recursive: true });
  await fsp.writeFile(ENV_FILE, raw, { mode: 0o600 });
}

// Matches the launcher's slug validator: lowercase, digits, hyphens, 1-63 long.
function validSlug(slug) {
  return typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) && !slug.endsWith('-');
}

function nowRfc3339(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400 * 1000);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Normalise a user-typed target to what the launcher stores — strip
// scheme/path/port, keep the host. Same rules as scope_targets.go.
function normaliseTarget(raw) {
  let v = String(raw || '').trim();
  if (!v) return '';
  try {
    if (v.includes('://') || v.startsWith('//')) {
      const u = new URL(v.startsWith('//') ? 'http:' + v : v);
      v = u.hostname;
    }
  } catch { /* fall through */ }
  if (v.includes('/') && /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(v)) return v; // CIDR
  v = v.split('/')[0];
  const at = v.lastIndexOf('@');
  if (at >= 0) v = v.slice(at + 1);
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    v = end >= 0 ? v.slice(1, end) : v.slice(1);
  } else if (!v.includes('::')) {
    const colon = v.indexOf(':');
    if (colon >= 0) v = v.slice(0, colon);
  }
  return v.toLowerCase();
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

async function writeFileSecret(p, data) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, data, { mode: 0o600 });
}

// ─── API ──────────────────────────────────────────────────────────────────

app.get('/api/health', async (_req, res) => {
  const binExists = fs.existsSync(DECEPTICON_BIN);
  const envExists = fs.existsSync(ENV_FILE);
  res.json({
    ok: true,
    decepticon_home: HOME,
    decepticon_bin: DECEPTICON_BIN,
    bin_exists: binExists,
    env_exists: envExists,
    port: PORT,
    node: process.version,
  });
});

app.get('/api/doctor', async (_req, res) => {
  const r = await decepticon(['doctor']);
  // Strip anything that looks like a secret (API-key previews, bearer tokens)
  // so a compromised UI / rebinding attempt cannot exfiltrate credential hints.
  const scrub = (s) => String(s || '')
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***')
    .replace(/sk-[A-Za-z0-9]{20,}/g, 'sk-***')
    .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1***')
    .replace(/([A-Z_]*API_KEY[A-Z_]*\s*[:=]\s*)\S+/g, '$1***');
  res.json({ code: r.code, stdout: scrub(r.stdout), stderr: scrub(r.stderr) });
});

app.get('/api/env', async (_req, res) => {
  const env = await readEnv();
  // Never expose the raw file (may contain secrets); reveal only booleans + model profile.
  const values = env.values || {};
  res.json({
    has_anthropic_key: Boolean((values.ANTHROPIC_API_KEY || '').startsWith('sk-ant-')),
    model_profile: values.DECEPTICON_MODEL_PROFILE || '',
    auth_priority: values.DECEPTICON_AUTH_PRIORITY || '',
    language: values.DECEPTICON_LANGUAGE || '',
    missing: env.error === 'missing',
  });
});

app.post('/api/env/anthropic-key', async (req, res) => {
  const key = String(req.body && req.body.key || '').trim();
  if (!/^sk-ant-[a-zA-Z0-9_-]{20,}$/.test(key)) {
    return res.status(400).json({ error: 'key must start with sk-ant- and be at least 20 chars' });
  }
  await writeEnvKey('ANTHROPIC_API_KEY', key);
  await writeEnvKey('DECEPTICON_AUTH_PRIORITY', 'anthropic_api');
  res.json({ ok: true });
});

app.get('/api/engagements', async (_req, res) => {
  const r = await decepticon(['engagements']);
  // The launcher writes the list to stderr (it uses stdout only for `--json`);
  // parse whichever stream carried content.
  const raw = (r.stdout || '') + (r.stderr || '');
  const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const items = lines.map((line) => {
    const m = line.match(/^(\S+)\s+(.+)$/);
    return m ? { slug: m[1], status: m[2].trim() } : { slug: line, status: '' };
  });
  res.json({ code: r.code, items });
});

app.post('/api/engagements', async (req, res) => {
  const body = req.body || {};
  const slug = String(body.slug || '').trim();
  if (!validSlug(slug)) {
    return res.status(400).json({ error: 'slug must be 1–63 chars: lowercase letters, digits, hyphens; cannot end with a hyphen' });
  }
  const inScope = String(body.in_scope || '')
    .split(/[\s,]+/)
    .map(normaliseTarget)
    .filter(Boolean);
  if (inScope.length === 0) {
    return res.status(400).json({ error: 'in_scope is required (at least one target)' });
  }
  const outScope = String(body.out_of_scope || '')
    .split(/[\s,]+/)
    .map(normaliseTarget)
    .filter(Boolean);
  // Overlap check — the launcher refuses this too.
  for (const d of outScope) {
    if (inScope.includes(d)) {
      return res.status(400).json({ error: `out_of_scope entry ${d} also appears in in_scope — the launcher will refuse this as a conflict` });
    }
  }
  const forbidden = String(body.forbidden_destinations || '')
    .split(/[\s,]+/)
    .map(normaliseTarget)
    .filter(Boolean);
  const windowDays = Math.max(1, Math.min(365, Number(body.window_days || 7)));

  const doc = buildRoeDocument(slug, inScope, outScope, windowDays, forbidden);
  const raw = JSON.stringify(doc, null, 2) + '\n';

  const workspacePath = path.join(WORKSPACE, slug, 'plan', 'roe.json');
  const trustedPath = path.join(TRUSTED, slug, 'roe.json');
  if (fs.existsSync(workspacePath) || fs.existsSync(trustedPath)) {
    return res.status(409).json({ error: `engagement "${slug}" already exists` });
  }
  await writeFileSecret(workspacePath, raw);
  await writeFileSecret(trustedPath, raw);
  res.json({ ok: true, slug, roe_path: workspacePath });
});

app.delete('/api/engagements/:slug', async (req, res) => {
  const slug = String(req.params.slug || '');
  if (!validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  await fsp.rm(path.join(WORKSPACE, slug), { recursive: true, force: true });
  await fsp.rm(path.join(TRUSTED, slug), { recursive: true, force: true });
  res.json({ ok: true });
});

app.get('/api/services', async (_req, res) => {
  const r = await docker(['ps', '--format', '{{json .}}', '--filter', 'label=com.docker.compose.project=decepticon']);
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  const items = lines.map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
  res.json({ items });
});

app.post('/api/services/up', async (_req, res) => {
  const r = await compose(['up', '-d']);
  res.json(r);
});

app.post('/api/services/down', async (_req, res) => {
  const r = await compose(['down']);
  res.json(r);
});

app.get('/api/logs/:container', async (req, res) => {
  const name = String(req.params.container || '');
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) return res.status(400).json({ error: 'bad name' });
  const tail = Math.max(1, Math.min(2000, Number(req.query.tail || 200)));
  const r = await docker(['logs', '--tail', String(tail), name]);
  res.type('text/plain').send(r.stdout + r.stderr);
});

// Launch interactive Red-agent CLI for one engagement in a new PowerShell window
// (the UI does this; the user still drives the TUI themself from there).
app.post('/api/attach', async (req, res) => {
  const slug = String(req.body && req.body.slug || '');
  if (!validSlug(slug)) return res.status(400).json({ error: 'invalid slug' });
  const cmd = `& '${DECEPTICON_BIN}' attach ${slug}`;
  try {
    spawn('powershell.exe', ['-NoExit', '-Command', cmd], { detached: true, stdio: 'ignore' }).unref();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// ─── start ────────────────────────────────────────────────────────────────

const server = app.listen(PORT, BIND, () => {
  const url = `http://${BIND}:${PORT}/`;
  console.log(`\nDecepticon Desktop listening at ${url}`);
  console.log(`decepticon home: ${HOME}`);
  console.log(`decepticon bin:  ${DECEPTICON_BIN} (exists=${fs.existsSync(DECEPTICON_BIN)})\n`);
  console.log('Press Ctrl+C to stop.\n');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
