// Measures what one "look at the page" costs an AI: a LeanTab text snapshot vs. a screenshot.
// Needs a running, paired LeanTab (this script connects as a peer with your local pairing token).
// usage: node bench/measure.mjs <url> [<url> ...]
// Text tokens are estimated as characters / 4. Image tokens use Anthropic's published estimate:
// width * height / 750, after scaling the image so its long edge is at most 1568 px.
import { Hub, loadToken } from '../server/index.js';

const hub = new Hub({ token: loadToken() });
await hub.start();
const session = 'bench-' + Date.now();
const call = (cmd, args, t = 60000) => hub.call(cmd, { session, ...args }, t);

function jpegSize(b64) {
  const b = Buffer.from(b64, 'base64');
  for (let i = 2; i < b.length - 9; ) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1], len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xc3) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}
const imageTokens = ({ w, h }) => {
  const s = Math.min(1, 1568 / Math.max(w, h));
  return Math.round((Math.round(w * s) * Math.round(h * s)) / 750);
};
const textOf = (r) => (typeof r === 'string' ? r : r?.text ?? '');

const rows = [];
for (const url of process.argv.slice(2)) {
  const opened = textOf(await call('navigate', { url, newTab: true }));
  const tab = +(opened.match(/tab (\d+)/) || [])[1];
  const inter = textOf(await call('snapshot', { tab, mode: 'interactive', maxChars: 60000 }));
  const full = textOf(await call('snapshot', { tab, mode: 'full', maxChars: 60000 }));
  const shot = await call('screenshot', { tab, quality: 60 });
  const size = shot?.image ? jpegSize(shot.image) : null;
  rows.push({
    url,
    interactive_chars: inter.length, interactive_tokens_est: Math.round(inter.length / 4),
    full_chars: full.length, full_tokens_est: Math.round(full.length / 4),
    screenshot_px: size ? `${size.w}x${size.h}` : 'n/a', screenshot_tokens_est: size ? imageTokens(size) : null,
    full_truncated: /truncated \(/.test(full),
  });
  await call('tabs', { action: 'close', tab });
}
console.log(JSON.stringify(rows, null, 2));
process.exit(0);
