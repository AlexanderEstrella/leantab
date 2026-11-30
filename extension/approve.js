const $ = (id) => document.getElementById(id);
const req = new URLSearchParams(location.search).get('req') || '';

function fmtSize(n) {
  if (!(n >= 0)) return 'unknown';
  if (n < 1024) return `${n} bytes`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB (${n} bytes)`;
  return `${(n / 1048576).toFixed(2)} MB (${n} bytes)`;
}
function answer(allow) {
  const trust = allow && !$('trustRow').hidden && $('trust').checked;
  chrome.runtime.sendMessage({ approve: req, allow, trust }).catch(() => {}).finally(() => window.close());
}

(async () => {
  const key = `approve:${req}`;
  const info = (await chrome.storage.session.get(key))[key];
  // only a real click by the user counts; a script on this page cannot press the buttons
  const onClick = (allow) => (e) => { if (e.isTrusted) answer(allow); };
  $('deny').addEventListener('click', onClick(false));
  if (!info) {
    $('name').textContent = 'This request has expired.';
    $('allow').disabled = true;
    return;
  }
  $('name').textContent = info.name;
  $('size').textContent = fmtSize(info.size);
  $('origin').textContent = info.origin;
  if (/^https?:\/\//.test(info.origin)) { // never offered for a sandboxed/opaque frame
    $('trustOrigin').textContent = info.origin;
    $('trustRow').hidden = false;
  }
  $('allow').addEventListener('click', onClick(true));
})();
