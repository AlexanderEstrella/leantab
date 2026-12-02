const $ = (id) => document.getElementById(id);
const STATUS = {
  unpaired: ['Not paired', 'unpaired'],
  connecting: ['Connecting', 'connecting'],
  connected: ['Connected', 'connected'],
  authfail: ['Wrong code or not a LeanTab server', 'unpaired'],
  replaced: ['Another Chrome window took over the connection', 'unpaired']
};

// "LT-<base64url of 32 bytes>" -> canonical base64url string, or null
function parseCode(raw) {
  const m = /^LT-([A-Za-z0-9_-]+)$/.exec(String(raw || '').trim());
  if (!m) return null;
  let bytes;
  try {
    const b = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch { return null; }
  if (bytes.length !== 32) return null;
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  const canon = btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return canon === m[1] ? canon : null;
}

async function showStatus() {
  const { pairKey } = await chrome.storage.local.get('pairKey');
  const { status, reason } = await chrome.storage.session.get(['status', 'reason']);
  const key = pairKey ? (status && STATUS[status] ? status : 'connecting') : 'unpaired';
  $('status').className = STATUS[key][1];
  $('txt').textContent = key === 'authfail' && reason ? `Not connected: ${reason}` : STATUS[key][0];
  $('reconnect').hidden = key !== 'replaced';
  $('code').placeholder = pairKey ? 'LT-... (saved; paste a new code to replace)' : 'LT-...';
}

// Support: a quiet footer link always, and a small card only after real use (7+ days and 100+ agent actions).
// "Not now" hides it for 60 days, a click on the coffee link for 180, "Don't ask again" for good. Counts stay local.
const SUPPORT_URL = 'https://buymeacoffee.com/alexestrella';
const DAY = 864e5;
async function showSupport() {
  const { usage = {}, support = {} } = await chrome.storage.local.get(['usage', 'support']);
  const used = (usage.acts || 0) >= 100 && Date.now() - (usage.since || Date.now()) >= 7 * DAY;
  const quiet = support.never || Date.now() < (support.snoozeUntil || 0);
  $('supportCard').hidden = !used || quiet;
}
const snooze = (days) => chrome.storage.local.set({ support: { snoozeUntil: Date.now() + days * DAY } });

async function showPerm() {
  const ok = await chrome.permissions.contains({ origins: ['<all_urls>'] });
  $('permTxt').textContent = ok ? 'Granted' : 'Not granted';
  $('perm').disabled = ok;
}

async function showTrusted() {
  const { trustedUploadOrigins } = await chrome.storage.local.get('trustedUploadOrigins');
  const list = Array.isArray(trustedUploadOrigins) ? trustedUploadOrigins : [];
  const ul = $('trusted');
  ul.replaceChildren();
  if (!list.length) {
    const li = document.createElement('li');
    li.textContent = 'none';
    ul.append(li);
  }
  for (const origin of list) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = origin;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Remove';
    btn.addEventListener('click', async () => {
      const cur = (await chrome.storage.local.get('trustedUploadOrigins')).trustedUploadOrigins;
      await chrome.storage.local.set({ trustedUploadOrigins: (Array.isArray(cur) ? cur : []).filter((o) => o !== origin) });
    });
    li.append(span, btn);
    ul.append(li);
  }
}

(async () => {
  const { port, allowAccept } = await chrome.storage.local.get(['port', 'allowAccept']);
  $('port').value = port || 17345;
  $('allowAccept').checked = allowAccept === true;
  await showStatus();
  await showPerm();
  await showTrusted();
  for (const a of document.querySelectorAll('a.support')) a.href = SUPPORT_URL;
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  await showSupport();
  document.querySelector('#supportCard a.support').addEventListener('click', () => snooze(180));
  $('supportLater').addEventListener('click', async () => { await snooze(60); showSupport(); });
  $('supportNever').addEventListener('click', async () => { await chrome.storage.local.set({ support: { never: true } }); showSupport(); });

  $('port').addEventListener('change', () => chrome.storage.local.set({ port: +$('port').value || 17345 }));
  $('allowAccept').addEventListener('change', () => chrome.storage.local.set({ allowAccept: $('allowAccept').checked }));
  $('save').addEventListener('click', async () => {
    const raw = $('code').value.trim();
    if (!raw) { $('msg').textContent = 'Paste the LT-... code first. (An empty box never removes your saved code.)'; return; }
    const key = parseCode(raw);
    if (!key) { $('msg').textContent = 'Not a valid pairing code (expected LT- followed by 43 characters).'; return; }
    await chrome.storage.local.set({ pairKey: key });
    $('code').value = '';
    $('msg').textContent = '';
    showStatus();
  });
  $('reconnect').addEventListener('click', () => chrome.storage.local.set({ reconnect: Date.now() }));
  $('perm').addEventListener('click', async () => {
    await chrome.permissions.request({ origins: ['<all_urls>'] });
    showPerm();
  });

  chrome.storage.onChanged.addListener(showStatus);
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.trustedUploadOrigins) showTrusted(); });
  chrome.permissions.onAdded.addListener(showPerm);
  chrome.permissions.onRemoved.addListener(showPerm);
})();
