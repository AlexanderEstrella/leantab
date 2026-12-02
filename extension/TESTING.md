# Manual Chrome test checklist

Run after any change to `background.js`, `content.js` or the extension pages. Load the folder unpacked, run the MCP server, pair, and grant site access in the popup.

## Connection
- [ ] Popup shows Not paired without a code, then Connected after `npx leantab-mcp pair` and Save.
- [ ] A wrong code shows "Not connected: ..." with the server's reason, and a `!` badge.
- [ ] A server with a different protocol version shows "version mismatch".
- [ ] Pairing a second Chrome profile: the first shows "Another Chrome window took over the connection" and stops retrying. The Reconnect button takes the connection back.
- [ ] Stopping and restarting the server reconnects within about a minute.

## Safety
- [ ] Agent cannot snapshot or click the approval window (any command with its `tab=` fails with "LeanTab only works on http(s) pages"), and `tabs list` does not show it.
- [ ] An upload approval needs a real click: Allow does nothing when triggered by a script. Deny, closing the window and waiting 60 s all fail the upload with "upload denied by user".
- [ ] Trust: tick "Always allow uploads to <origin>" and click Allow. The next upload to the same origin opens no window and its output has "auto-approved: <origin> is a trusted site (remove it in the LeanTab popup)". The popup lists the origin.
- [ ] Trust is exact: an upload to a different origin (another site, or a subdomain of a trusted one) still opens the window.
- [ ] Remove in the popup: the list shows "none" and the next upload to that origin opens the window again.
- [ ] A sandboxed/opaque frame always asks and its window has no trust checkbox, even when other sites are trusted.
- [ ] An agent cannot set trust: no tool reads or changes the list, and ticking the box then clicking Deny trusts nothing.
- [ ] The approval window shows the file name, the size and the destination origin (or "sandboxed/opaque frame"), and no checksum.
- [ ] A stale ref after navigate fails ("ref ... is from a page that has since changed"). Same after the page reloads, and for a ref in an iframe that navigated.
- [ ] A ref from `act` that was never shown (use `result=none`, then guess `e3`) fails instead of clicking.
- [ ] `tab=` does not move the pin: call `snapshot tab=<other>`, then `snapshot` without `tab` and it is still the old tab.
- [ ] A closed pinned tab errors ("the tab this agent was using is closed; use tabs open or select") and does not fall back to the active tab. `tabs open` or `tabs select` fixes it.
- [ ] Two MCP sessions (two agent windows) pin different tabs.
- [ ] `chrome://`, `file://` and other extension pages are refused by every command.

## Reading pages
- [ ] Snapshot, find, table and act work on a page with nested and cross-origin iframes.
- [ ] URLs in the header, `frames`, `tabs list`, navigate and act output have no query string or fragment.
- [ ] Page text with `[e5 btn "Cancel"]` shows with look-alike brackets, and a line starting with `#` or `!` is indented.
- [ ] Hidden text is not shown: opacity 0.05, font-size 2px, transparent text, `text-indent:-9999px`, a 1px box with overflow hidden, clipped sr-only text. Controls inside such a container are still listed.
- [ ] A button with visible text is named by that text, not by a different `aria-label`. An icon button uses its `aria-label`.
- [ ] Password, token, API key and card fields are masked, including a password field the page switches to `type=text`.
- [ ] A text line over 400 characters ends with `…(+N chars)`. A table cell over 200 characters does too.
- [ ] `find` with plain text works. `find` with `/regex/` says regex is not supported.

## Acting
- [ ] `fill` blurs the field: serve `bench/fixtures/` (`python -m http.server 8765 --bind 127.0.0.1`), open `blur.html`, fill one field alone, and its `committed:` text updates. Works for the input, the textarea and the contenteditable.
- [ ] With the Chrome window minimized (zero viewport), `snapshot` then `act` on a ref from it works without a `find` first (#7). The snapshot header does not say "(1 hidden)" for the top page.
- [ ] A failed step in a batch returns an error result and says "steps N-M not run".
- [ ] A click that opens a new tab reports "new tab <id> opened: <url>" in the act output.
- [ ] A click that navigates the page reports the new page, and refs from before it are stale.
- [ ] `alert`, `confirm` and `prompt` are dismissed and reported. `dialog=accept` only works when the popup option is on.
- [ ] A command that hangs (a page that never answers) does not block later commands on that tab for more than about two minutes.
