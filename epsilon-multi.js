#!/usr/bin/env node
// epsilon-multi.js — Epsilon Miner (mining.epsilons.io) multi-account CLI.
//
// Prinsip:
//   - satu akun = satu file token sendiri (state/<nama>.json, mode 600)
//   - tidak ada state global, jadi akun tidak bisa saling menimpa sesi
//   - request diberi jeda manusiawi + retry 429/5xx
//   - akun dijalankan berurutan dengan stagger (default 45s), bukan serentak
//   - proxy opsional per akun (butuh paket undici)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '2.0.0';

/* ───────────────────────────── argumen ───────────────────────────── */
const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const arg = (k, d = null) => {
  const i = argv.indexOf(k);
  return i > -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const has = (k) => argv.includes(k);

const QUIET = has('--quiet') || has('-q');
const DRY = has('--dry-run');
const JSONOUT = has('--json');
const COLOR = !QUIET && !process.env.NO_COLOR && !!process.stdout.isTTY;

/* ───────────────────────────── banner ───────────────────────────── */
const ESC = (c) => (s) => (COLOR ? `\x1b[${c}m${s}\x1b[0m` : String(s));
const dim = ESC('2'), bold = ESC('1'), cyan = ESC('36'), magenta = ESC('35'), green = ESC('32'), yellow = ESC('33'), red = ESC('31');

function banner() {
  if (QUIET || !process.stdout.isTTY) return;
  const rows = [
    ['E P S I L O N', 'multi-account'],
    ['project', 'Epsilon Miner · mining.epsilons.io'],
    ['author', '19Seniman'],
    ['build', `v${VERSION}`],
  ];
  const w = Math.max(...rows.map((r) => (r[0] + '  ' + r[1]).length)) + 4;
  const bar = (l, r) => dim(l + '─'.repeat(w) + r);
  const row = (a, b) => dim('│') + ' ' + bold(a.padEnd(9)) + ' ' + b.padEnd(w - 11) + dim('│');
  console.log('');
  console.log(bar('┌', '┐'));
  console.log(dim('│') + ' ' + cyan(bold('E P S I L O N')) + dim('  multi-account'.padEnd(w - 14)) + dim('│'));
  for (const [a, b] of rows.slice(1)) console.log(row(a, b));
  console.log(bar('└', '┘'));
  console.log('');
}

/* ───────────────────────────── util ───────────────────────────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const jitter = (ms, spread = 0.25) => Math.round(ms * rnd(1 - spread, 1 + spread));
const nf = (n, d = 4) => (typeof n === 'number' ? n.toLocaleString('id-ID', { maximumFractionDigits: d }) : n ?? '-');
const fmtLeft = (ms) => {
  if (!Number.isFinite(ms) || ms <= 0) return 'siap';
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000);
  return h ? `${h}j ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
};
const stamp = () => new Date().toLocaleTimeString('id-ID', { hour12: false });
const tag = (name) => dim(`[${name}]`);

/* ───────────────────────────── env & config ───────────────────────────── */
function readEnvFile(p) {
  const out = {};
  if (!fs.existsSync(p)) return out;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v !== '') out[m[1]] = v;
  }
  return out;
}
const ENV = { ...readEnvFile(path.join(HERE, '.env')), ...process.env };
const API = ENV.EPS_API || 'https://api.epsilons.io/api/v1';
const ACCOUNTS_FILE = path.join(HERE, ENV.ACCOUNTS_FILE || 'accounts.json');
const STATE_DIR = path.join(HERE, ENV.STATE_DIR || 'state');
const LOG_DIR = path.join(HERE, ENV.LOG_DIR || 'logs');

const HUMAN_MIN = Number(ENV.HUMAN_MIN_MS || 600);
const HUMAN_MAX = Number(ENV.HUMAN_MAX_MS || 1800);
const STAGGER = Number(arg('--stagger', ENV.STAGGER_SECONDS || 45));
const POLL = Math.max(20, Number(ENV.POLL_SECONDS || 60));
const MAX_ROUNDS = Number(ENV.MAX_ROUNDS || 0);

function loadAccounts() {
  let raw = null;
  try {
    // Notepad di Windows bisa menyimpan UTF-8 dengan BOM — buang sebelum parse.
    const text = fs.readFileSync(ACCOUNTS_FILE, 'utf8').replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`accounts.json tidak bisa dibaca: ${e.message}`);
  }

  let list = [];
  if (raw) {
    const arr = Array.isArray(raw) ? raw : raw.accounts || [];
    list = arr.map((a, i) => ({
      name: String(a.name || `acc${i + 1}`).replace(/[^A-Za-z0-9._-]/g, '_'),
      initData: a.initData || a.init_data || '',
      proxy: a.proxy || '',
      note: a.note || '',
    }));
  }

  // fallback: .env satu akun (kompatibel dengan epsilon.js)
  if (!list.length && ENV.INIT_DATA) {
    list = [{ name: 'default', initData: ENV.INIT_DATA, proxy: ENV.PROXY || '', note: 'dari .env' }];
  }

  const only = arg('--only');
  if (only) {
    const pick = new Set(only.split(',').map((s) => s.trim()).filter(Boolean));
    list = list.filter((a) => pick.has(a.name));
  }
  return list;
}

/* ───────────────────────────── state per akun ───────────────────────────── */
function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}
const statePath = (name) => path.join(STATE_DIR, `${name}.json`);

function loadState(name) {
  try {
    return JSON.parse(fs.readFileSync(statePath(name), 'utf8'));
  } catch {
    return {};
  }
}
function saveState(name, obj) {
  ensureDir(STATE_DIR);
  const p = statePath(name);
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch {}
}

/* ───────────────────────────── logger ───────────────────────────── */
function makeLog(name) {
  ensureDir(LOG_DIR);
  const file = path.join(LOG_DIR, `${name}.log`);
  return (msg, level = 'info') => {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}`;
    try { fs.appendFileSync(file, line + '\n'); } catch {}
    if (JSONOUT) return;
    const painted =
      level === 'ok' ? green(msg) : level === 'warn' ? yellow(msg) : level === 'err' ? red(msg) : msg;
    console.log(`${dim(stamp())} ${tag(name)} ${painted}`);
  };
}

/* ───────────────────────────── http ───────────────────────────── */
let ProxyAgentCache;
async function dispatcherFor(proxy) {
  if (!proxy) return undefined;
  if (ProxyAgentCache === undefined) {
    try {
      const mod = await import('undici');
      ProxyAgentCache = mod.ProxyAgent;
    } catch {
      ProxyAgentCache = null;
    }
  }
  if (!ProxyAgentCache) throw new Error('proxy diset tapi paket undici belum ada — jalankan: npm i undici');
  return new ProxyAgentCache(proxy);
}

class Account {
  constructor(def) {
    this.name = def.name;
    this.initData = def.initData;
    this.proxy = def.proxy;
    this.note = def.note;
    this.log = makeLog(def.name);
    this.dispatcher = undefined;
    this.rounds = 0;
  }

  state() { return loadState(this.name); }
  token() { return this.state().token || ''; }

  async ensureDispatcher() {
    if (this.dispatcher === undefined) this.dispatcher = await dispatcherFor(this.proxy);
    return this.dispatcher;
  }

  async pause() {
    if (ENV.NO_PACING === '1') return;
    await sleep(jitter(rnd(HUMAN_MIN, HUMAN_MAX), 0.2));
  }

  async api(endpoint, { method = 'GET', body, auth = true } = {}) {
    await this.pause();
    const headers = {
      accept: 'application/json',
      origin: 'https://mining.epsilons.io',
      referer: 'https://mining.epsilons.io/',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const tok = this.token();
    if (auth && tok) headers.authorization = `Bearer ${tok}`;
    const dispatcher = await this.ensureDispatcher();

    const call = () =>
      fetch(API + endpoint, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(dispatcher ? { dispatcher } : {}),
      });

    let res = await call();
    for (let i = 1; i <= 3 && (res.status === 429 || res.status >= 500); i++) {
      const wait = jitter(1500 * Math.pow(2, i), 0.3);
      this.log(`rate-limit ${res.status} · tunggu ${Math.round(wait / 1000)}s (${i}/3)`, 'warn');
      await sleep(wait);
      res = await call();
    }

    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
    if (!res.ok) {
      const e = new Error(`${res.status} ${data?.error?.message || data?.message || ''}`.trim());
      e.status = res.status; e.code = data?.error?.code; e.data = data;
      throw e;
    }
    return data;
  }

  async login() {
    if (!this.initData) throw new Error('initData kosong');
    if (DRY) { this.log('dry-run · login dilewati', 'warn'); return null; }
    const r = await this.api('/auth/telegram', { method: 'POST', body: { initData: this.initData }, auth: false });
    if (!r?.token) throw new Error('tidak ada token di respons: ' + JSON.stringify(r).slice(0, 160));
    saveState(this.name, {
      token: r.token,
      user: r.user || null,
      at: new Date().toISOString(),
      proxy: this.proxy || undefined,
    });
    const u = r.user || {};
    this.log(`login OK · ${u.username ? '@' + u.username : u.firstName || u.id || 'user'}`, 'ok');
    return r;
  }

  async ensureLogin() {
    if (this.token()) {
      try {
        await this.api('/auth/me');
        return true;
      } catch (e) {
        if (e.status !== 401) throw e;
        this.log('JWT kedaluwarsa — login ulang', 'warn');
      }
    }
    await this.login();
    return true;
  }

  async mining() {
    return this.api('/mining');
  }
  async start() {
    if (DRY) { this.log('dry-run · start mining dilewati', 'warn'); return null; }
    const r = await this.api('/mining/start', { method: 'POST', body: {} });
    this.log(`mining dimulai · reward ${nf(r?.rewardEps)} EPS`, 'ok');
    return r;
  }
  async claim() {
    if (DRY) { this.log('dry-run · claim dilewati', 'warn'); return null; }
    const r = await this.api('/mining/claim', { method: 'POST', body: {} });
    this.log(`claim ✓ · +${nf(r?.rewardEps ?? r?.reward)} EPS · balance ${nf(r?.balance)} EPS`, 'ok');
    return r;
  }
  async tasks(auto = false, code = '') {
    const d = await this.api('/tasks');
    const list = d?.tasks || [];
    if (!list.length) { this.log('tidak ada task'); return []; }
    if (!auto) return list;

    for (const t of list) {
      if (t.completed || t.status === 'COMPLETED' || t.status === 'APPROVED') continue;
      if (t.verifyMode === 'code' && !code) { this.log(`lewati ${t.id} · butuh --code`, 'warn'); continue; }
      try {
        if (DRY) { this.log(`dry-run · task ${t.id} dilewati`, 'warn'); continue; }
        const body = t.verifyMode === 'code' ? { code } : {};
        const r = await this.api(`/tasks/${t.id}/complete`, { method: 'POST', body });
        if (r?.alreadyDone) this.log(`task ${t.id} · sudah pernah diklaim`);
        else this.log(`task ✓ ${(t.title || t.id).slice(0, 36)} · +${nf(r?.reward ?? t.reward)} EPS`, 'ok');
      } catch (e) {
        this.log(`task ✗ ${t.id}: ${e.message}`, 'err');
      }
    }
    return list;
  }
  async profile() {
    const [p, m] = await Promise.all([
      this.api('/auth/profile').catch(() => null),
      this.api('/mining').catch(() => null),
    ]);
    return { profile: p, mining: m };
  }
}

/* ───────────────────────────── tabel ───────────────────────────── */
const strip = (s) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '');
const vlen = (s) => [...strip(s)].length;
const padTo = (s, n, right = false) => {
  const gap = ' '.repeat(Math.max(0, n - vlen(s)));
  return right ? gap + strip(s) : strip(s) + gap;
};
function table(headers, rows, aligns = []) {
  if (JSONOUT) return;
  const cols = headers.map((h, i) => Math.max(vlen(h), ...rows.map((r) => vlen(r[i]))));
  const D = COLOR ? '\x1b[2m' : '', B = COLOR ? '\x1b[1m' : '', R = COLOR ? '\x1b[0m' : '';
  const rule = (l, m, r) => D + l + cols.map((w) => '─'.repeat(w + 2)).join(m) + r + R;
  console.log(rule('┌', '┬', '┐'));
  console.log(D + '│' + R + headers.map((h, i) => ` ${B}${padTo(h, cols[i])}${R} `).join(D + '│' + R) + D + '│' + R);
  console.log(rule('├', '┼', '┤'));
  for (const r of rows) {
    console.log(D + '│' + R + r.map((c, i) => ` ${padTo(c ?? '-', cols[i], aligns[i] === 'r')} `).join(D + '│' + R) + D + '│' + R);
  }
  console.log(rule('└', '┴', '┘'));
}

/* ───────────────────────────── runner ───────────────────────────── */
function accountSummary(a) {
  const s = a.state();
  const u = s.user || {};
  return {
    name: a.name,
    user: u.username ? '@' + u.username : u.firstName || u.id || '-',
    hasToken: !!s.token,
    loginAt: s.at || null,
    proxy: a.proxy ? 'ya' : '-',
    note: a.note || '',
  };
}

async function runAll(fn) {
  const list = loadAccounts();
  if (!list.length) {
    console.error('Tidak ada akun. Salin accounts.example.json → accounts.json lalu isi initData.');
    process.exit(1);
  }
  const parallel = has('--parallel');
  const results = [];
  const errors = [];

  if (parallel) {
    await Promise.all(
      list.map((def) =>
        (async () => {
          const a = new Account(def);
          try { results.push(await fn(a)); }
          catch (e) { errors.push([a.name, e.message]); a.log(`gagal: ${e.message}`, 'err'); }
        })()
      )
    );
    return { results, errors };
  }

  for (let i = 0; i < list.length; i++) {
    const a = new Account(list[i]);
    try { results.push(await fn(a)); }
    catch (e) { errors.push([a.name, e.message]); a.log(`gagal: ${e.message}`, 'err'); }
    if (i < list.length - 1 && STAGGER > 0) {
      const wait = jitter(STAGGER * 1000, 0.3);
      if (!QUIET) console.log(dim(`  … jeda ${Math.round(wait / 1000)}s sebelum akun berikutnya`));
      await sleep(wait);
    }
  }
  return { results, errors };
}

/* ───────────────────────────── perintah ───────────────────────────── */
async function cmdList() {
  const list = loadAccounts();
  if (!list.length) {
    console.log('belum ada akun di accounts.json');
    return { results: [], errors: [] };
  }
  const rows = list.map((d) => {
    const a = new Account(d);
    const s = accountSummary(a);
    return [s.name, s.hasToken ? green('ada') : yellow('belum'), s.user, s.proxy, s.note || '-'];
  });
  if (JSONOUT) {
    console.log(JSON.stringify(list.map((d) => accountSummary(new Account(d))), null, 2));
    return { results: [], errors: [] };
  }
  table(['AKUN', 'TOKEN', 'USER', 'PROXY', 'CATATAN'], rows);
  console.log(dim(`total ${list.length} akun · file ${path.basename(ACCOUNTS_FILE)}`));
  return { results: [], errors: [] };
}

async function cmdLogin() {
  const { errors } = await runAll(async (a) => {
    await a.login();
    return a.name;
  });
  if (errors.length && !JSONOUT) console.log(red(`\n${errors.length} akun gagal: ${errors.map((e) => e[0]).join(', ')}`));
  return { errors };
}

async function cmdStatus() {
  const { results, errors } = await runAll(async (a) => {
    if (DRY && !a.token()) {
      a.log('dry-run · belum ada token, dilewati', 'warn');
      return { name: a.name, user: '-', balance: 0, status: 'dry', left: '-', reward: null };
    }
    await a.ensureLogin();
    const { profile, mining } = await a.profile();
    const u = profile?.user || a.state().user || {};
    const left = mining?.readyAt ? mining.readyAt - Date.now() : 0;
    return {
      name: a.name,
      user: u.username ? '@' + u.username : u.firstName || u.id || '-',
      balance: mining?.balance ?? u.balance ?? 0,
      status: mining?.status ?? '-',
      left: mining?.status === 'MINING' ? fmtLeft(left) : '-',
      reward: mining?.rewardEps,
    };
  });

  if (JSONOUT) {
    console.log(JSON.stringify(results, null, 2));
    return { results, errors };
  }

  const rows = results.map((r) => [
    r.name,
    r.user,
    `${nf(r.balance)} EPS`,
    r.status === 'READY' ? green('READY') : r.status === 'MINING' ? cyan(r.status) : r.status,
    r.left,
  ]);
  if (rows.length) table(['AKUN', 'USER', 'BALANCE', 'MINING', 'SELESAI'], rows, [0, 0, 'r', 0, 0]);
  if (errors.length) {
    console.log(red('\nakun bermasalah:'));
    for (const [n, m] of errors) console.log(`  ${n}: ${m}`);
  }
  const total = results.reduce((s, r) => s + (Number(r.balance) || 0), 0);
  if (rows.length) console.log(dim(`total balance ${nf(total)} EPS dari ${results.length} akun`));
  return { results, errors };
}

async function cmdAction(kind) {
  const { errors } = await runAll(async (a) => {
    await a.ensureLogin();
    if (kind === 'start') return a.start();
    if (kind === 'claim') return a.claim();
    if (kind === 'mining') {
      const m = await a.mining();
      const left = m?.readyAt ? m.readyAt - Date.now() : 0;
      a.log(`${m?.status ?? '-'} · reward ${nf(m?.rewardEps)} EPS · ${m?.status === 'MINING' ? fmtLeft(left) + ' lagi' : 'siap'} · balance ${nf(m?.balance)} EPS`);
      return m;
    }
    if (kind === 'tasks') return a.tasks(has('--auto'), arg('--code', ''));
    if (kind === 'referral') {
      const r = await a.api('/referral');
      a.log(JSON.stringify(r).slice(0, 200));
      return r;
    }
    throw new Error('aksi tidak dikenal: ' + kind);
  });
  return { errors };
}

async function cmdAuto() {
  console.log(dim(`auto · poll ${POLL}s · stagger ${STAGGER}s · ${MAX_ROUNDS ? MAX_ROUNDS + ' putaran' : 'tanpa batas'} · Ctrl+C stop`));
  const list = loadAccounts();
  if (!list.length) { console.error('belum ada akun'); process.exit(1); }
  const sessions = list.map((d) => new Account(d));

  if (DRY && sessions.every((a) => !a.token())) {
    console.log(yellow('dry-run · belum ada token sama sekali, auto tidak dijalankan'));
    return;
  }

  // login awal satu per satu, dengan stagger
  for (let i = 0; i < sessions.length; i++) {
    const a = sessions[i];
    try { await a.ensureLogin(); } catch (e) { a.log(`login gagal: ${e.message}`, 'err'); }
    if (i < sessions.length - 1 && STAGGER > 0) await sleep(jitter(STAGGER * 1000, 0.3));
  }

  let round = 0;
  for (;;) {
    round += 1;
    if (MAX_ROUNDS && round > MAX_ROUNDS) { console.log(dim(`batas ${MAX_ROUNDS} putaran — berhenti`)); break; }
    if (!QUIET && !JSONOUT) console.log(dim(`\n— putaran ${round} · ${stamp()} —`));

    for (let i = 0; i < sessions.length; i++) {
      const a = sessions[i];
      try {
        const m = await a.mining();
        if (m.status === 'IDLE') await a.start();
        else if (m.status === 'READY') await a.claim();
        else {
          const left = (m.readyAt || 0) - Date.now();
          a.log(`${m.status.toLowerCase()} · ${fmtLeft(left)} lagi · ${nf(m.balance)} EPS`);
        }
        if (has('--tasks')) await a.tasks(true, arg('--code', ''));
      } catch (e) {
        a.log(`error: ${e.message}`, 'err');
        if (e.status === 401) {
          a.log('sesi habis — coba login ulang dari initData', 'warn');
          try { await a.login(); } catch (e2) { a.log(`login ulang gagal: ${e2.message}`, 'err'); }
        }
      }
      if (i < sessions.length - 1 && STAGGER > 0) await sleep(jitter(STAGGER * 1000, 0.3));
    }

    if (MAX_ROUNDS && round >= MAX_ROUNDS) {
      if (!QUIET && !JSONOUT) console.log(dim(`batas ${MAX_ROUNDS} putaran — selesai`));
      break;
    }
    const wait = jitter(POLL * 1000, 0.2);
    if (!QUIET && !JSONOUT) console.log(dim(`  … putaran berikutnya dalam ${Math.round(wait / 1000)}s`));
    await sleep(wait);
  }
}

function cmdAdd() {
  const name = arg('--name');
  const initData = arg('--init-data') || arg('--initData');
  const proxy = arg('--proxy', '');
  if (!name) {
    console.error('pemakaian: node epsilon-multi.js add --name acc1 --init-data "query_id=...&hash=..." [--proxy http://...]');
    process.exit(1);
  }
  const clean = String(name).replace(/[^A-Za-z0-9._-]/g, '_');
  let cfg = { accounts: [] };
  try { cfg = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch {}
  if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
  const existing = cfg.accounts.find((a) => a.name === clean);
  if (existing) {
    if (initData) existing.initData = initData;
    if (proxy) existing.proxy = proxy;
    console.log(`akun ${clean} diperbarui`);
  } else {
    cfg.accounts.push({ name: clean, initData: initData || '', proxy: proxy || '' });
    console.log(`akun ${clean} ditambahkan (${cfg.accounts.length} total)`);
  }
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try { fs.chmodSync(ACCOUNTS_FILE, 0o600); } catch {}
}

function help() {
  console.log(`epsilon-multi.js — Epsilon Miner multi-akun (mining.epsilons.io)

  node epsilon-multi.js list                       daftar akun + status token
  node epsilon-multi.js login                      login semua akun (initData → JWT)
  node epsilon-multi.js status                     tabel balance + status mining semua akun
  node epsilon-multi.js mining                     status sesi tiap akun
  node epsilon-multi.js start                      mulai mining di semua akun
  node epsilon-multi.js claim                      klaim reward yang sudah READY
  node epsilon-multi.js tasks [--auto] [--code X]  daftar / selesaikan task
  node epsilon-multi.js auto [--tasks]             loop: start → tunggu → claim
  node epsilon-multi.js referral                   info referral per akun
  node epsilon-multi.js add --name acc1 --init-data "..." [--proxy ...]

Opsi global
  --only acc1,acc2   batasi ke akun tertentu
  --stagger 45       jeda antar akun dalam detik (default 45)
  --parallel         jalankan akun bersamaan (stagger diabaikan)
  --dry-run          tidak mengirim POST (start/claim/tasks/login dilewati)
  --json             keluaran JSON (status/list)
  --quiet, -q        sembunyikan banner dan jeda tercetak

File
  accounts.json      daftar akun: [{ name, initData, proxy? }]
  state/<nama>.json  token per akun (mode 600, terpisah)
  logs/<nama>.log    log per akun
  .env               ACCOUNTS_FILE, POLL_SECONDS, MAX_ROUNDS, HUMAN_MIN_MS, HUMAN_MAX_MS, NO_PACING`);
}

/* ───────────────────────────── main ───────────────────────────── */
banner();
try {
  if (cmd === 'list') await cmdList();
  else if (cmd === 'login') await cmdLogin();
  else if (cmd === 'status' || cmd === 'me') await cmdStatus();
  else if (cmd === 'auto') await cmdAuto();
  else if (cmd === 'add') cmdAdd();
  else if (['mining', 'start', 'claim', 'tasks', 'referral'].includes(cmd)) await cmdAction(cmd);
  else help();
} catch (e) {
  console.error(red('error:'), e.message);
  if (e.code) console.error(dim('code  :'), e.code);
  if (e.data) console.error(dim('detail:'), JSON.stringify(e.data).slice(0, 300));
  process.exit(1);
}
