// LeanTab background worker: connects to the local MCP server over a
// localhost WebSocket (after a pairing handshake, see PROTOCOL.md), fans
// commands out to every frame, and stitches the per-frame results into one
// compact tree in document order.
const VERSION = chrome.runtime.getManifest().version;
const PROTO = 2;
const DEFAULT_PORT = 17345;
const NEED_ACCESS = 'LeanTab needs site access: open the LeanTab popup and click Allow';
const WEB_ONLY = 'LeanTab only works on http(s) pages';
const TAB_CLOSED = 'the tab this agent was using is closed; use tabs open or select';
const mem = { last: new Map() }; // tabId -> last rendered lines (for diffs)
const docs = new Map(); // tabId -> Map<frameId, documentId>, recorded only from output the agent has seen
const chains = new Map(); // tabId -> tail of the command queue for that tab
const cancelled = new Set(); // command ids the server gave up on
const approvals = new Map(); // upload approval id -> { done(allow), winId }
let ws = null; // current socket (authenticated or not); ws.authed is set once the handshake passed
let retryTimer = null;
let backoff = 3000;
let nextAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanUrl = (u) => { try { const x = new URL(u); x.search = ''; x.hash = ''; return x.href; } catch { return ''; } };
const isWeb = (u) => /^https?:\/\//.test(u || '') || u === 'about:blank';

// ---------------- crypto (HMAC-SHA256 handshake) ----------------
const enc = new TextEncoder();
const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)));
// standard or url-safe base64, padded or not
function b64ToBytes(s) {
  const b = String(s).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0));
}
async function hmacKey(pairKey) {
  const raw = b64ToBytes(pairKey);
  if (raw.length !== 32) throw new Error('bad pairing key');
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function mac(key, text) {
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------------- connection ----------------
// status: unpaired | connecting | connected | authfail | replaced (the popup reads status and reason)
function setStatus(status, reason = '') {
  chrome.action.setBadgeText({ text: status === 'connected' ? '' : status === 'authfail' ? '!' : 'off' });
  chrome.action.setBadgeBackgroundColor({ color: '#b00' });
  chrome.storage.session.set({ status, reason });
}
function scheduleRetry() {
  clearTimeout(retryTimer);
  const wait = backoff;
  backoff = Math.min(backoff * 2, 60000);
  nextAt = Date.now() + wait;
  retryTimer = setTimeout(connect, wait);
}
function dropSocket() {
  const old = ws;
  ws = null;
  try { old?.close(); } catch {}
}
function markCancelled(id) {
  cancelled.add(id);
  if (cancelled.size > 500) cancelled.delete(cancelled.values().next().value);
}

// force: the user changed the pairing or port, so ignore a "replaced" stop
async function connect(force = false) {
  const { pairKey, port } = await chrome.storage.local.get(['pairKey', 'port']);
  const { status } = await chrome.storage.session.get('status');
  let key = null;
  if (pairKey) { try { key = await hmacKey(pairKey); } catch {} }
  if (ws || (status === 'replaced' && !force)) return;
  clearTimeout(retryTimer);
  if (!key) return setStatus('unpaired'); // never open a socket until paired
  let sock;
  try { sock = new WebSocket(`ws://127.0.0.1:${port || DEFAULT_PORT}/`); } catch { setStatus('connecting'); return scheduleRetry(); }
  ws = sock;
  if (force || status !== 'authfail') setStatus('connecting'); // keep the '!' badge while retrying after a refusal

  let why = ''; // why the handshake failed, if it did
  let waiter = null; // the handshake step waiting for a message of type waiter.t
  const next = (t) => new Promise((res) => { waiter = { t, res }; });
  const authTimer = setTimeout(() => { if (!sock.authed) { why ||= 'no valid reply from the server'; sock.close(); } }, 5000);

  sock.onerror = () => {};
  sock.onclose = (ev) => {
    clearTimeout(authTimer);
    waiter?.res(null);
    if (ws !== sock) return; // stale socket: must not touch badge or retry state
    ws = null;
    if (ev.code === 4000) return setStatus('replaced'); // another Chrome took over: do not fight it
    if (!sock.authed) {
      if (ev.code === 4426) why ||= 'version mismatch';
      else if (ev.code === 4401) why ||= 'wrong pairing code';
    }
    if (!sock.authed && why) setStatus('authfail', why); else setStatus('connecting');
    scheduleRetry();
  };
  sock.onmessage = (ev) => {
    if (ws !== sock || typeof ev.data !== 'string') return;
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (sock.authed) return dispatch(sock, m);
    // before auth only the handshake replies count; everything else is ignored
    if (m.t === 'denied') why = String(m.reason || 'denied').slice(0, 100);
    else if (waiter?.t === m.t) { const w = waiter; waiter = null; w.res(m); }
  };

  // the server speaks first: challenge -> hello -> ok (the server proves it holds the key too)
  try {
    const ch = await next('challenge');
    if (!ch) return; // closed; onclose has handled it
    if (ch.proto !== PROTO) throw new Error('version mismatch');
    if (!/^[0-9a-f]{32}$/.test(ch.ns)) throw new Error('not a LeanTab server');
    const nc = randHex(16);
    const ok = next('ok');
    sock.send(JSON.stringify({ t: 'hello', role: 'ext', nc, mac: await mac(key, `ext|${ch.ns}|${nc}`), proto: PROTO, v: VERSION }));
    const m = await ok;
    if (!m) return;
    if (!sameHex(m.mac, await mac(key, `srv|${nc}|${ch.ns}`))) throw new Error('the server did not prove it has the pairing code');
    if (ws !== sock) return;
    sock.authed = true;
    clearTimeout(authTimer);
    backoff = 3000;
    cancelled.clear();
    setStatus('connected');
  } catch (e) {
    why ||= String(e?.message || e).slice(0, 100);
    try { sock.close(); } catch {}
  }
}

// authenticated traffic: commands run concurrently (each tab serializes itself)
function dispatch(sock, m) {
  if (m.t === 'cancel') { if (m.id !== undefined && m.id !== null) markCancelled(m.id); return; }
  if (m.id === undefined || m.id === null || typeof m.cmd !== 'string') return;
  (async () => {
    let out;
    try { out = { id: m.id, ok: true, result: await handle(m.cmd, m.args && typeof m.args === 'object' ? m.args : {}, { id: m.id }) }; }
    catch (e) { out = { id: m.id, ok: false, error: String(e?.message || e) }; }
    if (cancelled.delete(m.id)) return; // the server no longer wants an answer
    try { if (ws === sock) sock.send(JSON.stringify(out)); } catch {}
  })();
}

setInterval(() => { if (ws?.authed && ws.readyState === 1) ws.send('{"ping":1}'); }, 20000);
chrome.alarms.create('leantab-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { if (!ws && Date.now() >= nextAt) connect(); });
chrome.storage.onChanged.addListener((c, area) => {
  if (area !== 'local' || !(c.port || c.pairKey || c.reconnect)) return;
  dropSocket();
  clearTimeout(retryTimer);
  backoff = 3000;
  nextAt = 0;
  connect(true);
});
connect();

// ---------------- per-tab state ----------------
chrome.tabs.onRemoved.addListener((tabId) => {
  docs.delete(tabId);
  mem.last.delete(tabId);
});
// a new main-frame document makes every earlier ref stale
chrome.webNavigation.onCommitted.addListener((d) => { if (d.frameId === 0) docs.delete(d.tabId); });

// commands on one tab run one at a time; a hung command lets go of the queue after 120 s
function withTab(tabId, fn) {
  const prev = chains.get(tabId) || Promise.resolve();
  const run = prev.then(fn);
  const tail = withTimeout(run, 120000, 'command').catch(() => {});
  chains.set(tabId, tail);
  tail.then(() => { if (chains.get(tabId) === tail) chains.delete(tabId); });
  return run;
}

// ---------------- frame messaging ----------------
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })]).finally(() => clearTimeout(t));
}
class StaleRef extends Error {
  constructor(ref) { super(`ref ${ref} is from a page that has since changed; take a new snapshot`); }
}
// content.js is injected on demand and is idempotent; call before talking to frames
async function ensureContent(tabId) {
  await webTab(tabId);
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] }); }
  catch { /* a frame that cannot be scripted is reported by toFrame as unreadable */ }
}
async function inject(tabId, frameId) {
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content.js'] });
}
async function toFrame(tabId, frameId, cmd, opts = {}, ms = 5000, documentId) {
  const msg = { cmd, fid: frameId, opts };
  const to = documentId ? { frameId, documentId } : { frameId };
  try {
    return await withTimeout(chrome.tabs.sendMessage(tabId, msg, to), ms, `frame ${frameId}`);
  } catch (e) {
    if (!/Receiving end|establish connection/i.test(e.message)) throw e;
    await inject(tabId, frameId);
    return await withTimeout(chrome.tabs.sendMessage(tabId, msg, to), ms, `frame ${frameId}`);
  }
}
// A ref belongs to the document the agent was shown. Send to that document only; no record means stale.
async function toRef(tabId, frameId, ref, cmd, opts = {}, ms = 5000) {
  const docId = docs.get(tabId)?.get(frameId);
  if (!docId) throw new StaleRef(ref);
  let cur;
  try { cur = await chrome.webNavigation.getFrame({ tabId, frameId }); } catch { throw new StaleRef(ref); }
  if (cur?.documentId !== docId) throw new StaleRef(ref);
  try {
    return await toFrame(tabId, frameId, cmd, opts, ms, docId);
  } catch (e) {
    if (/No frame with id|No document|document ?id/i.test(e.message)) throw new StaleRef(ref);
    throw e;
  }
}
// webNavigation forgets child frames after a back/forward-cache restore, so
// cross-check with the scripting API; a frame with an unknown parent is treated as a child of the top frame
async function frames(tabId) {
  const wn = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
  const have = new Set(wn.map((f) => f.frameId));
  try {
    const ex = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => location.href });
    for (const r of ex) if (!have.has(r.frameId)) { wn.push({ frameId: r.frameId, parentFrameId: undefined, url: r.result, documentId: r.documentId }); have.add(r.frameId); }
  } catch {}
  return wn;
}
const parentOf = (f) => (f.parentFrameId !== undefined ? f.parentFrameId : 0);
async function allFrames(tabId, cmd, opts, ms) {
  await ensureContent(tabId);
  const fs = await frames(tabId);
  return Promise.all(fs.map(async (f) => {
    try { return { ...f, r: await toFrame(tabId, f.frameId, cmd, opts, ms, f.documentId) }; }
    catch (e) { return { ...f, err: e.message }; }
  }));
}
function parseRef(ref) {
  const m = /^(?:f(\d+))?e(\d+)$/.exec(String(ref || '').trim());
  if (!m) throw new Error(`bad ref "${ref}" (expected e12 or f3e12)`);
  return { fid: m[1] ? +m[1] : 0, ref: m[0] };
}
// Remember the document of each frame whose refs the agent has just been shown.
// replace: the output covered the whole page, so forget every other frame.
function recordDocs(tabId, seen, replace) {
  const m = replace ? new Map() : docs.get(tabId) || new Map();
  for (const f of seen) m.set(f.frameId, f.documentId);
  docs.set(tabId, m);
}

// ---------------- tabs ----------------
const assertWeb = (t) => { if (!isWeb(t.url || t.pendingUrl)) throw new Error(WEB_ONLY); return t; };
const webTab = async (id) => assertWeb(await chrome.tabs.get(id)); // throws if there is no such tab
// The tab each agent session works in is pinned per session. Only tabs open/select and navigate newTab move it.
const pinKey = (a) => `pin:${String(a.session || '').slice(0, 64)}`;
const setPin = (a, id) => chrome.storage.session.set({ [pinKey(a)]: id });
async function tabFor(a) {
  if (a.tab) return (await webTab(+a.tab)).id; // this call only; the pin stays where it is
  const key = pinKey(a);
  const pinned = (await chrome.storage.session.get(key))[key];
  if (pinned !== undefined) {
    let t;
    try { t = await chrome.tabs.get(pinned); } catch { throw new Error(TAB_CLOSED); }
    return assertWeb(t).id; // never fall back to the user's active tab
  }
  // first command of this session: pin the active tab, but never follow the user afterwards
  let [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!t) [t] = await chrome.tabs.query({ active: true, windowType: 'normal' });
  if (!t) throw new Error('no active tab; use tabs action=open');
  assertWeb(t);
  await setPin(a, t.id);
  return t.id;
}
const locked = async (a, fn) => { const tabId = await tabFor(a); return withTab(tabId, () => fn(tabId)); };
function checkUrl(u) {
  let x;
  try { x = new URL(String(u).trim()); } catch { throw new Error('only http(s) URLs are allowed'); }
  if (x.protocol === 'http:' || x.protocol === 'https:' || x.href === 'about:blank') return x.href;
  throw new Error('only http(s) URLs are allowed');
}
// before: the URL before the command. Without it the caller is navigating by definition.
async function waitLoad(tabId, timeout = 20000, before) {
  const end = Date.now() + timeout;
  let navigated = before === undefined;
  await sleep(250);
  for (;;) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'loading' || (before !== undefined && t.url !== before)) navigated = true;
    if (t.status === 'complete' || Date.now() >= end) break;
    await sleep(200);
  }
  if (!navigated) return;
  // iframe-heavy apps attach frames after "complete": wait until the frame tree stops changing
  let prev = -1, stable = 0;
  const fend = Date.now() + Math.min(timeout, 5000);
  while (Date.now() < fend && stable < 2) {
    await sleep(300);
    const fs = await frames(tabId);
    stable = fs.length === prev ? stable + 1 : 0;
    prev = fs.length;
  }
}

// ---------------- rendering ----------------
const host = (u) => { try { const x = new URL(u); return x.host || x.protocol; } catch { return ''; } };
const fname = (id) => (id ? `f${id}` : 'top');

function stitch(results, opts) {
  const byId = new Map(results.map((f) => [f.frameId, f]));
  const kids = new Map();
  for (const f of results) { const p = f.frameId === 0 ? -1 : parentOf(f); if (p >= 0) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(f); } }
  const placed = new Set();
  const lines = [];
  const pad = (n) => ' '.repeat(n);
  function emit(fid, base) {
    const f = byId.get(fid);
    placed.add(fid);
    if (!f) return;
    if (f.err || !f.r) { lines.push(`${pad(base)}[frame ${fname(fid)} unreadable: ${f.err || 'no response'}]`); return; }
    if (f.r.error) { lines.push(`${pad(base)}[frame ${fname(fid)}: ${f.r.error}]`); return; }
    for (const it of f.r.items) {
      if (it.frame === undefined) { lines.push(pad(base + it.d) + it.s); continue; }
      const sib = kids.get(fid) || [];
      const child = sib.find((c) => c.r && c.r.idx === it.frame);
      if (!child) {
        const pending = sib.find((c) => !c.r && !placed.has(c.frameId));
        if (pending) { placed.add(pending.frameId); lines.push(`${pad(base + it.d)}[frame ${fname(pending.frameId)} unreadable: ${pending.err}]`); }
        continue;
      }
      placed.add(child.frameId);
      if (child.r.hidden) continue;
      lines.push(`${pad(base + it.d)}[frame ${fname(child.frameId)} "${(child.r.title || it.name || '').replace(/"/g, "'").slice(0, 50)}" ${host(child.url)}]`);
      emit(child.frameId, base + it.d + 1);
    }
  }
  const root = opts.frame !== undefined ? +opts.frame : opts._scopeFid !== undefined ? opts._scopeFid : 0;
  emit(root, 0);
  if (root === 0) {
    for (const f of results) {
      if (placed.has(f.frameId) || !f.r || f.r.hidden || !f.r.items?.length) continue;
      lines.push(`[frame ${fname(f.frameId)} (unplaced) "${(f.r.title || '').slice(0, 50)}" ${host(f.url)}]`);
      emit(f.frameId, 1);
    }
  }
  return { lines, placed };
}

// Returns `seen`: the frames whose refs appear in the output. The caller records them (recordDocs)
// only when the agent really gets to see this output; a baseline render must not be recorded.
async function render(tabId, opts = {}) {
  const o = { mode: opts.mode || 'full', maxRows: opts.maxRows ?? (opts.mode === 'interactive' ? 5 : 20), listCap: opts.listCap ?? 30, lineMax: opts.lineMax || 400 };
  const tab = await chrome.tabs.get(tabId);
  let results;
  if (opts.scope) {
    const { fid, ref } = parseRef(opts.scope);
    await ensureContent(tabId);
    const all = await frames(tabId);
    // the scoped frame plus every descendant frame (so nested frames inside the scope still resolve)
    const want = new Set([fid]);
    let grew = true;
    while (grew) { grew = false; for (const f of all) if (!want.has(f.frameId) && (f.parentFrameId === undefined || want.has(f.parentFrameId))) { want.add(f.frameId); grew = true; } }
    results = await Promise.all(all.filter((f) => want.has(f.frameId)).map(async (f) => {
      try {
        const r = f.frameId === fid ? await toRef(tabId, f.frameId, ref, 'snap', { ...o, scope: ref }) : await toFrame(tabId, f.frameId, 'snap', o, 5000, f.documentId);
        return { ...f, r };
      } catch (e) { return { ...f, err: e.message }; }
    }));
    opts._scopeFid = fid;
  } else {
    results = await allFrames(tabId, 'snap', o);
  }
  const { lines, placed } = stitch(results, opts);
  const seen = results.filter((f) => placed.has(f.frameId) && f.r && !f.r.error && !f.r.hidden && f.documentId);
  const alerts = [...new Set(results.flatMap((f) => f.r?.alerts || []))].slice(0, 6);
  const nFrames = results.length, hidden = results.filter((f) => f.r?.hidden).length;
  const head = [`# ${tab.title} | ${cleanUrl(tab.url)} | tab ${tabId} | ${nFrames} frame${nFrames === 1 ? '' : 's'}${hidden ? ` (${hidden} hidden)` : ''}`];
  for (const a of alerts) head.push(`! ${a}`);
  if (!opts.scope && opts.frame === undefined && o.mode === 'full' && o.maxRows === 20 && o.listCap === 30) mem.last.set(tabId, lines);
  return { head, lines, results, seen };
}

function budget(text, maxChars, mode) {
  const max = maxChars || 15000;
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max);
  return text.slice(0, cut > 0 ? cut : max) + `\n… truncated (${text.length} chars total). ${mode === 'interactive' ? 'Use find "<text>" first, or scope=<ref>, frame=<id>.' : 'Narrow it: mode=interactive, scope=<ref>, frame=<id>, or find.'}`;
}

// Lines that changed between two renders; null when too much changed to list.
function changes(before, after) {
  const count = new Map();
  for (const l of before) count.set(l, (count.get(l) || 0) + 1);
  const added = [];
  for (const l of after) { const c = count.get(l) || 0; if (c > 0) count.set(l, c - 1); else added.push('+ ' + l.trim()); }
  const removed = [];
  for (const [l, c] of count) for (let i = 0; i < c; i++) removed.push('- ' + l.trim());
  const n = added.length + removed.length;
  if (n === 0) return ['no visible change'];
  if (n > 80) return null;
  return [`changes (${added.length} added, ${removed.length} removed):`, ...removed, ...added];
}

// ---------------- dialog hooks (MAIN world; serialized by executeScript, so self-contained) ----------------
// Until untilMs, alert/confirm/prompt are answered per policy and recorded instead of opening a
// native dialog. The natives live in a closure under a non-enumerable window[key].
function installDialogHooks(key, policy, untilMs) {
  if (Object.prototype.hasOwnProperty.call(window, key)) return;
  const nat = { alert: window.alert, confirm: window.confirm, prompt: window.prompt };
  const records = [];
  const live = () => Date.now() < untilMs;
  const rec = (type, message, result) => {
    if (records.length < 50) records.push({ type, message: String(message === undefined || message === null ? '' : message).slice(0, 300), result });
  };
  const mine = {
    alert(...args) {
      if (!live()) { restore(); return nat.alert.apply(window, args); }
      rec('alert', args[0], 'ok');
    },
    confirm(...args) {
      if (!live()) { restore(); return nat.confirm.apply(window, args); }
      const r = policy === 'accept';
      rec('confirm', args[0], r ? 'accepted' : 'dismissed');
      return r;
    },
    prompt(...args) {
      if (!live()) { restore(); return nat.prompt.apply(window, args); }
      const r = policy === 'accept' ? (args[1] === undefined || args[1] === null ? '' : args[1]) : null;
      rec('prompt', args[0], r === null ? 'dismissed' : 'accepted');
      return r;
    }
  };
  const restore = () => {
    for (const n of ['alert', 'confirm', 'prompt']) if (window[n] === mine[n]) window[n] = nat[n];
  };
  window.alert = mine.alert;
  window.confirm = mine.confirm;
  window.prompt = mine.prompt;
  Object.defineProperty(window, key, { value: { records, restore }, enumerable: false, configurable: true, writable: false });
  setTimeout(restore, Math.max(0, untilMs - Date.now()) + 50);
}
// The page could tamper with the records, so check every one: known types and results only, flat text, at most 20.
function removeDialogHooks(key) {
  if (!Object.prototype.hasOwnProperty.call(window, key)) return [];
  const st = window[key];
  try { st.restore(); } catch (e) {}
  delete window[key];
  const out = [];
  for (const r of Array.isArray(st?.records) ? st.records : []) {
    if (out.length >= 20) break;
    if (r && ['alert', 'confirm', 'prompt'].includes(r.type) && ['ok', 'accepted', 'dismissed'].includes(r.result)) {
      out.push({ type: r.type, result: r.result, message: String(r.message).replace(/\s+/g, ' ').replace(/\[/g, '‹').replace(/\]/g, '›').slice(0, 300) });
    }
  }
  return out;
}
async function setDialogHooks(tabId, key, policy, untilMs) {
  try { await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: installDialogHooks, args: [key, policy, untilMs] }); } catch {}
}
async function takeDialogHooks(tabId, key) {
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: removeDialogHooks, args: [key] });
    return res.flatMap((r) => r.result || []);
  } catch { return []; }
}

// ---------------- commands ----------------
async function snapshotBody(tabId, a) {
  const { head, lines, results, seen } = await render(tabId, a);
  recordDocs(tabId, seen, !a.scope && a.frame === undefined);
  if (a.format === 'json') {
    const fr = results.map((f) => ({ id: f.frameId, parent: f.parentFrameId, url: cleanUrl(f.url), title: f.r?.title, hidden: f.r?.hidden, error: f.err || f.r?.error, items: f.r?.items }));
    return { text: budget(JSON.stringify({ tab: tabId, header: head, frames: fr }), a.maxChars || 30000) };
  }
  return { text: budget([...head, ...lines].join('\n'), a.maxChars, a.mode) };
}
const cmdSnapshot = (a) => locked(a, (tabId) => snapshotBody(tabId, a));

const checkCancel = (ctx) => { if (ctx && cancelled.has(ctx.id)) throw new Error('cancelled'); };

// the frame that holds keyboard focus, for press without a ref
async function focusedFrame(tabId) {
  const res = await allFrames(tabId, 'focus', {}, 1500);
  const f = res.find((x) => x.r?.focus) || [...res].reverse().find((x) => x.r?.active);
  return f ? f.frameId : 0;
}

function cmdAct(a, ctx) {
  return locked(a, async (tabId) => {
    const steps = a.steps?.length ? a.steps : [a];
    const result = a.result || 'diff';
    const notes = [];
    let policy = 'dismiss';
    if (a.dialog === 'accept') {
      const { allowAccept } = await chrome.storage.local.get('allowAccept');
      if (allowAccept === true) policy = 'accept';
      else notes.push('dialog=accept ignored (treated as dismiss): enable "Let agents accept confirm dialogs" in the LeanTab popup to allow it');
    }
    const before = (await chrome.tabs.get(tabId)).url;
    await ensureContent(tabId);
    if (result === 'diff' && !mem.last.has(tabId)) await render(tabId, { mode: 'full' }); // baseline only: its refs are never recorded
    const baseline = mem.last.get(tabId) || [];
    const log = [];
    let navigated = false, failed = false, ran = 0;
    const opened = []; // tabs the page opened while we acted
    const onNew = (t) => { if (t.openerTabId === tabId) opened.push(t.id); };
    chrome.tabs.onCreated.addListener(onNew);
    const key = `__lt${randHex(12)}`;
    await setDialogHooks(tabId, key, policy, Date.now() + 60000);
    let records = [];
    try {
      for (const [i, s] of steps.entries()) {
        checkCancel(ctx);
        ran = i + 1;
        const tag = `step ${ran} ${s.action} ${s.ref || ''}`;
        const fail = (msg) => { log.push(`${tag}: ERROR ${msg}`); failed = true; };
        let fid = 0, ref = null;
        if (s.ref) {
          try { ({ fid, ref } = parseRef(s.ref)); } catch (e) { fail(e.message); break; }
        } else if (s.action === 'press') fid = await focusedFrame(tabId);
        else if (s.action !== 'scroll') { fail('missing ref'); break; }
        const opts = { ref, action: s.action, value: s.value, settle: s.settle };
        let r;
        try {
          r = ref ? await toRef(tabId, fid, ref, 'act', opts, 15000) : await toFrame(tabId, fid, 'act', opts, 15000);
        } catch (e) {
          if (e instanceof StaleRef) { fail(e.message); break; }
          const t = await chrome.tabs.get(tabId);
          if (t.status === 'loading' || t.url !== before || /port closed|frame was removed|back\/forward cache/i.test(e.message)) { navigated = true; log.push(`${tag}: ok (page navigated)`); break; }
          fail(e.message);
          break;
        }
        if (r?.error) { fail(r.error); break; }
        log.push(`${tag}: ok${r.note ? ` (${r.note})` : ''}${r.state && steps.length > 1 ? '' : r.state ? ` -> ${r.state}` : ''}`);
      }
      if (ran < steps.length) log.push(`steps ${ran + 1}-${steps.length} not run`);
      checkCancel(ctx);
      await waitLoad(tabId, navigated ? 20000 : 3000, navigated ? undefined : before);
    } finally {
      chrome.tabs.onCreated.removeListener(onNew);
      records = await takeDialogHooks(tabId, key);
    }
    checkCancel(ctx);
    const out = [...log, ...notes];
    for (const d of records) out.push(`dialog ${d.type}: "${d.message}" -> ${d.result}${d.type === 'confirm' && d.result === 'dismissed' ? ' (rerun with dialog=accept if intended)' : ''}`);
    for (const id of opened.slice(0, 10)) {
      try { const t = await chrome.tabs.get(id); out.push(`new tab ${id} opened: ${cleanUrl(t.url || t.pendingUrl)}`); } catch {}
    }
    const tab = await chrome.tabs.get(tabId);
    if (tab.url !== before) out.push(`url: ${cleanUrl(tab.url)}`);
    const finish = () => ({ text: budget(out.join('\n'), a.maxChars), ...(failed && { isError: true }) });
    if (result === 'none') return finish();
    const { head, lines, seen } = await render(tabId, { mode: result === 'interactive' ? 'interactive' : 'full' });
    recordDocs(tabId, seen, true); // the agent sees this render (or its diff), so its refs are valid
    const logLen = out.length;
    if (result === 'diff' && tab.url !== before) out.push('new page:', ...head, ...lines);
    else if (result === 'diff') out.push(...(changes(baseline, lines) || ['page changed substantially; new snapshot:', ...head, ...lines]));
    else out.push(...head, ...lines);
    // after a failed step the agent mostly needs the error, not a long page dump
    if (failed && out.length - logLen > 10) out.splice(logLen + 10, Infinity, `… (+${out.length - logLen - 10} more lines; take a snapshot)`);
    return finish();
  });
}

// ---------------- upload ----------------
// origin of the frame holding the target; a frame with no http(s) origin is sandboxed or opaque
async function frameOrigin(tabId, frameId) {
  try {
    const u = new URL((await chrome.webNavigation.getFrame({ tabId, frameId })).url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch {}
  return 'sandboxed/opaque frame';
}
// sites the user marked as trusted (approval window checkbox); only the popup and the approval window write this
async function isTrusted(origin) {
  if (!/^https?:\/\//.test(origin)) return false; // sandboxed/opaque frames always ask
  const { trustedUploadOrigins } = await chrome.storage.local.get('trustedUploadOrigins');
  return Array.isArray(trustedUploadOrigins) && trustedUploadOrigins.includes(origin);
}
async function addTrusted(origin) {
  if (!/^https?:\/\//.test(origin)) return;
  const { trustedUploadOrigins } = await chrome.storage.local.get('trustedUploadOrigins');
  const list = Array.isArray(trustedUploadOrigins) ? trustedUploadOrigins : [];
  if (!list.includes(origin)) await chrome.storage.local.set({ trustedUploadOrigins: [...list, origin] });
}
// opens the approval window; resolves true only when the user clicks Allow
async function askApproval(info, ctx) {
  const id = randHex(12);
  const key = `approve:${id}`;
  await chrome.storage.session.set({ [key]: info });
  let win;
  try {
    win = await chrome.windows.create({ url: `approve.html?req=${id}`, type: 'popup', width: 460, height: 420 });
  } catch (e) {
    await chrome.storage.session.remove(key);
    throw e;
  }
  return new Promise((resolve) => {
    const finish = (allow) => {
      if (!approvals.has(id)) return;
      approvals.delete(id);
      clearTimeout(timer);
      clearInterval(poll);
      chrome.storage.session.remove(key);
      if (win?.id !== undefined) chrome.windows.remove(win.id).catch(() => {});
      resolve(allow);
    };
    const timer = setTimeout(() => finish(false), 60000);
    const poll = setInterval(() => { if (ctx && cancelled.has(ctx.id)) finish(false); }, 500);
    approvals.set(id, { done: finish, winId: win?.id, origin: info.origin });
  });
}
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.approve !== 'string' || !sender.url || !sender.url.startsWith(chrome.runtime.getURL('approve.html'))) return;
  const a = approvals.get(msg.approve);
  if (!a) return;
  const allow = msg.allow === true;
  // answer first: the window closes right after this message, and a close counts as deny
  a.done(allow);
  if (allow && msg.trust === true) addTrusted(a.origin);
});
chrome.windows.onRemoved.addListener((winId) => {
  for (const a of approvals.values()) if (a.winId === winId) a.done(false);
});

// Path B, runs in the page's MAIN world in the one frame that holds the target: click the
// marked element the way a user would and give the file to the file input the page tries to open.
function uploadViaPicker(nonce, name, mime, b64) {
  const sel = `[data-lt-t="${nonce}"]`;
  const find = (root) => {
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const h of root.querySelectorAll('*')) if (h.shadowRoot) { const r = find(h.shadowRoot); if (r) return r; }
    return null;
  };
  const el = find(document);
  if (!el) return { ok: false, how: 'target element not found' };
  el.removeAttribute('data-lt-t');
  const P = HTMLInputElement.prototype;
  const dClick = Object.getOwnPropertyDescriptor(P, 'click');
  const dPicker = Object.getOwnPropertyDescriptor(P, 'showPicker');
  const origClick = P.click, origPicker = P.showPicker;
  return (async () => {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], name, { type: mime });
      let taken = false;
      let hit;
      const caught = new Promise((res) => { hit = res; });
      const wrap = (orig, how) => function (...args) {
        if (!taken && this instanceof HTMLInputElement && this.type === 'file') {
          taken = true;
          const input = this;
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          setTimeout(() => {
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }, 0);
          hit(how);
          return undefined;
        }
        return orig.apply(this, args);
      };
      if (typeof origClick === 'function') P.click = wrap(origClick, 'picker hook (click)');
      if (typeof origPicker === 'function') P.showPicker = wrap(origPicker, 'picker hook (showPicker)');
      const r = el.getBoundingClientRect();
      const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
      const fire = (type) => el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { ...init, pointerId: 1, isPrimary: true }));
      for (const t of ['pointerover', 'mouseover', 'pointerdown', 'mousedown']) fire(t);
      if (el.focus) el.focus({ preventScroll: true });
      for (const t of ['pointerup', 'mouseup']) fire(t);
      el.click();
      const how = await Promise.race([caught, new Promise((res) => setTimeout(() => res(null), 1500))]);
      return how ? { ok: true, how } : { ok: false, how: 'the page did not open a file picker' };
    } finally {
      if (dClick) Object.defineProperty(P, 'click', dClick); else delete P.click;
      if (dPicker) Object.defineProperty(P, 'showPicker', dPicker); else delete P.showPicker;
    }
  })();
}

function cmdUpload(a, ctx) {
  return locked(a, async (tabId) => {
    const { fid, ref } = parseRef(a.ref);
    let bytes;
    try { bytes = b64ToBytes(a.data); } catch { throw new Error('upload data is not valid base64'); }
    if (!a.name || !bytes.length) throw new Error('upload needs a file name and data');
    const before = (await chrome.tabs.get(tabId)).url;
    await ensureContent(tabId);
    if (!mem.last.has(tabId)) await render(tabId, { mode: 'full' }); // baseline only: its refs are never recorded
    const baseline = mem.last.get(tabId) || [];
    const origin = await frameOrigin(tabId, fid);
    const trusted = await isTrusted(origin);
    if (!trusted) {
      const allow = await askApproval({ name: String(a.name).slice(0, 200), size: bytes.length, origin }, ctx);
      if (!allow) throw new Error('upload denied by user');
    }
    checkCancel(ctx);
    const payload = { ref, name: a.name, mime: a.mime, data: a.data };
    let line;
    try {
      let r = await toRef(tabId, fid, ref, 'upload', payload, 20000);
      if (r?.marker) {
        // path B: let the page open its picker in the MAIN world of this document
        let b;
        try {
          const ex = await chrome.scripting.executeScript({ target: { tabId, documentIds: [docs.get(tabId)?.get(fid)] }, world: 'MAIN', func: uploadViaPicker, args: [r.marker, a.name, a.mime, a.data] });
          b = ex[0]?.result;
        } catch (e) { b = { ok: false, how: e.message }; }
        if (b?.ok) { await sleep(300); r = { ok: true, note: `file set via ${b.how}` }; }
        else r = await toRef(tabId, fid, ref, 'uploadNear', payload, 20000);
      }
      line = r?.error ? `ERROR ${r.error}` : `ok: ${r.note}`;
    } catch (e) { line = `ERROR ${e.message}`; }
    await waitLoad(tabId, 3000, before);
    const out = [`upload ${a.name} -> ${a.ref}: ${line}`];
    if (trusted) out.push(`auto-approved: ${origin} is a trusted site (remove it in the LeanTab popup)`);
    const tab = await chrome.tabs.get(tabId);
    if (tab.url !== before) out.push(`url: ${cleanUrl(tab.url)}`);
    const { lines, seen } = await render(tabId, { mode: 'full' });
    recordDocs(tabId, seen, true);
    out.push(...(changes(baseline, lines) || ['page changed substantially; take a snapshot']));
    return { text: budget(out.join('\n')) };
  });
}

async function cmdNavigate(a) {
  const url = a.url ? checkUrl(a.url) : null;
  const fresh = a.newTab && url;
  let tabId;
  if (fresh) {
    tabId = (await chrome.tabs.create({ url, active: true })).id;
    await setPin(a, tabId);
  } else tabId = await tabFor(a);
  return withTab(tabId, async () => {
    if (!fresh) {
      if (url) await chrome.tabs.update(tabId, { url });
      else if (a.go === 'back' || a.go === 'forward') {
        const fn = a.go === 'back' ? chrome.tabs.goBack : chrome.tabs.goForward;
        try { await fn(tabId); } catch { await chrome.scripting.executeScript({ target: { tabId }, func: (n) => history.go(n), args: [a.go === 'back' ? -1 : 1] }); }
      }
      else if (a.go === 'reload') await chrome.tabs.reload(tabId);
    }
    await waitLoad(tabId);
    docs.delete(tabId);
    mem.last.delete(tabId);
    if (a.snapshot && a.snapshot !== 'none') return snapshotBody(tabId, { tab: tabId, mode: a.snapshot, maxChars: a.maxChars });
    const t = await chrome.tabs.get(tabId);
    return { text: `loaded: ${t.title} | ${cleanUrl(t.url)} | tab ${tabId}` };
  });
}

const cmdFind = (a) => locked(a, async (tabId) => {
  const res = await allFrames(tabId, 'find', { query: a.query, limit: a.limit || 25 }, 8000);
  recordDocs(tabId, res.filter((f) => f.r?.hits?.length && f.documentId), false); // hits carry refs
  const out = [];
  for (const f of res) {
    if (f.r?.error) { out.push(`${fname(f.frameId)}: ${f.r.error}`); continue; }
    for (const h of f.r?.hits || []) out.push(`${fname(f.frameId)}: ${h}`);
  }
  return { text: out.length ? out.slice(0, a.limit || 25).join('\n') : `no match for "${a.query}"` };
});

const cmdTable = (a) => locked(a, async (tabId) => {
  const { fid, ref } = parseRef(a.ref);
  await ensureContent(tabId);
  const r = await toRef(tabId, fid, ref, 'table', { ref, offset: a.offset, limit: a.limit, refs: a.refs }, 15000);
  if (r.error) throw new Error(r.error);
  if (a.format === 'json') return { text: JSON.stringify(r) };
  const esc = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const rows = (r.header ? [r.header] : []).concat(r.rows).map((row) => row.map((c) => esc(c || '')).join(','));
  const end = r.offset + r.rows.length;
  return { text: `${rows.join('\n')}\n# rows ${r.offset + 1}-${end} of ${r.total}${end < r.total ? ` (next: offset=${end})` : ''}` };
});

const cmdWait = (a) => locked(a, async (tabId) => {
  const end = Date.now() + (a.timeout || 10000);
  while (Date.now() < end) {
    const res = await allFrames(tabId, 'hasText', { text: a.text || a.gone }, 2000);
    const found = res.some((f) => f.r?.found);
    if (a.text && found) return { text: `found "${a.text}"` };
    if (a.gone && !found) return { text: `"${a.gone}" is gone` };
    await sleep(300);
  }
  throw new Error(`timed out waiting for ${a.text ? `"${a.text}"` : `"${a.gone}" to disappear`}`);
});

const cmdFrames = (a) => locked(a, async (tabId) => {
  const res = await allFrames(tabId, 'meta', {}, 3000);
  return { text: res.map((f) => `${fname(f.frameId)} parent=${f.frameId === 0 ? '-' : fname(parentOf(f))} ${f.r ? `${f.r.hidden ? 'hidden' : `${f.r.w}x${f.r.h}`} "${f.r.title || ''}"` : `unreadable: ${f.err}`} ${cleanUrl(f.url)}`).join('\n') };
});

async function cmdTabs(a) {
  if (a.action === 'open') {
    const t = await chrome.tabs.create({ url: checkUrl(a.url || 'about:blank'), active: true });
    await setPin(a, t.id);
    if (a.url) await waitLoad(t.id);
    return { text: `opened tab ${t.id}` };
  }
  if (a.action === 'select') {
    if (!a.tab) throw new Error('tabs action=select needs tab (an id from tabs_list)');
    const t = await webTab(+a.tab);
    await chrome.tabs.update(t.id, { active: true });
    await setPin(a, t.id);
    return { text: `selected tab ${t.id}` };
  }
  if (a.action === 'close') {
    // no tab given: this agent's own pinned tab. Never the user's active tab, so an unpinned session must name one.
    if (!a.tab && (await chrome.storage.session.get(pinKey(a)))[pinKey(a)] === undefined) throw new Error('tabs action=close needs tab (an id from tabs_list)');
    const id = await tabFor(a);
    await chrome.tabs.remove(id);
    return { text: `closed tab ${id}` };
  }
  const pinned = (await chrome.storage.session.get(pinKey(a)))[pinKey(a)];
  const tabs = (await chrome.tabs.query({})).filter((t) => isWeb(t.url)); // never list the approval window or other extension pages
  return { text: tabs.map((t) => `${t.id}${t.id === pinned ? '*' : ''}${t.active ? ' (active)' : ''} ${t.title?.slice(0, 60)} | ${cleanUrl(t.url)}`).join('\n') };
}

const cmdScreenshot = (a) => locked(a, async (tabId) => {
  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.update(tabId, { active: true });
  let clip = null;
  if (a.ref) {
    const { fid, ref } = parseRef(a.ref);
    await ensureContent(tabId);
    const r = await toRef(tabId, fid, ref, 'rect', { ref });
    if (r.error) throw new Error(r.error);
    clip = { x: r.x, y: r.y, w: r.w, h: r.h, dpr: r.dpr };
    // add iframe offsets up the chain
    const all = await frames(tabId);
    let cur = all.find((f) => f.frameId === fid);
    while (cur && cur.frameId !== 0) {
      const meta = await toFrame(tabId, cur.frameId, 'meta');
      const pid = parentOf(cur);
      if (pid < 0) break;
      const pr = await toFrame(tabId, pid, 'rect', { childIdx: meta.idx });
      if (pr.error) break;
      // clip to this frame's visible viewport, then move into parent coordinates
      const x1 = Math.max(clip.x, 0), y1 = Math.max(clip.y, 0);
      const x2 = Math.min(clip.x + clip.w, meta.w), y2 = Math.min(clip.y + clip.h, meta.h);
      clip = { x: x1 + pr.x, y: y1 + pr.y, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1), dpr: pr.dpr };
      cur = all.find((f) => f.frameId === pid);
    }
    await sleep(150);
  }
  const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: a.quality || 60 });
  if (!clip) return { image: url.split(',')[1], mime: 'image/jpeg' };
  const blob = await (await fetch(url)).blob();
  const bmp = await createImageBitmap(blob);
  const s = clip.dpr || 1;
  // intersect the element box with the captured viewport
  const x0 = clip.x * s, y0 = clip.y * s;
  const x = Math.max(0, x0), y = Math.max(0, y0);
  const w = Math.max(1, Math.min(bmp.width, x0 + clip.w * s) - x), h = Math.max(1, Math.min(bmp.height, y0 + clip.h * s) - y);
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').drawImage(bmp, x, y, w, h, 0, 0, w, h);
  const out = await c.convertToBlob({ type: 'image/jpeg', quality: (a.quality || 60) / 100 });
  const buf = new Uint8Array(await out.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { image: btoa(bin), mime: 'image/jpeg' };
});

const COMMANDS = Object.assign(Object.create(null), { snapshot: cmdSnapshot, act: cmdAct, upload: cmdUpload, navigate: cmdNavigate, find: cmdFind, table: cmdTable, wait_for: cmdWait, frames: cmdFrames, tabs: cmdTabs, screenshot: cmdScreenshot });
async function handle(cmd, args, ctx) {
  const f = COMMANDS[cmd];
  if (!f) throw new Error(`unknown command ${cmd}`);
  if (!(await chrome.permissions.contains({ origins: ['<all_urls>'] }))) throw new Error(NEED_ACCESS);
  const out = await f(args, ctx);
  if (cmd === 'act') countAct();
  return out;
}
// Local only, never sent anywhere: the popup uses it to decide when to show the support card.
async function countAct() {
  const { usage = {} } = await chrome.storage.local.get('usage');
  await chrome.storage.local.set({ usage: { since: usage.since || Date.now(), acts: (usage.acts || 0) + 1 } });
}
