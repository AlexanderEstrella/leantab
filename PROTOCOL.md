# LeanTab wire protocol (v2)

The MCP server and the Chrome extension talk over a WebSocket on `127.0.0.1:<port>` (default 17345).
Every connection must prove it holds the pairing token before anything else happens.

## Pairing token
- 32 random bytes, created by the server on first run.
- Stored as hex in `%APPDATA%\LeanTab\token` on Windows, `~/.leantab/token` elsewhere. Directory mode 0700, file mode 0600 where the OS supports it.
- The pairing code shown to the user is `LT-` + base64url(token bytes), with no padding. `node index.js pair` prints it, creating the token if it is missing.
- The extension stores the decoded bytes, as base64url, in `chrome.storage.local.pairKey`. Without a pairKey the extension never connects.

## Handshake (all frames are JSON text)
1. Server, on open: `{"t":"challenge","ns":"<32 hex>","proto":2,"v":"<server version>"}`
2. Client: `{"t":"hello","role":"ext"|"peer","nc":"<32 hex>","mac":"<hex HMAC-SHA256(token, role+'|'+ns+'|'+nc)>","proto":2,"v":"<version>"}`
3. The server checks the following. On any failure it sends `{"t":"denied","reason":"..."}` and closes. The close code is 4426 for a proto mismatch and 4401 otherwise.
   - proto == 2;
   - the MAC, with `crypto.timingSafeEqual`;
   - the role matches the Origin: `ext` requires an Origin of `chrome-extension://<id>`, which must equal `LEANTAB_EXT_ID` when that is set; `peer` requires no Origin header.
4. Server: `{"t":"ok","mac":"<hex HMAC-SHA256(token, 'srv|'+nc+'|'+ns)>"}`. The client verifies this before it accepts any command. On a mismatch it closes. The extension also shows a `!` badge.
5. After `ok`:
   - server→ext: `{"id":n,"cmd":"...","args":{...}}`; ext→server: `{"id":n,"ok":true,"result":...}` or `{"id":n,"ok":false,"error":"..."}`
   - peer→server: `{"id":n,"cmd":"...","args":{...},"timeout":ms}`; server→peer: same reply shape as ext→server.
   - server→ext `{"t":"cancel","id":n}` when a command times out, the MCP client cancels the request, or the peer that sent it disconnects. The extension stops an `act` before its next step and ignores late results.
   - peer→server `{"t":"cancel","id":n}`, using the peer's own id, when its MCP client cancels. The owner forwards it as a cancel of the matching ext id.
   - Every command's args carry `session`: a random id per MCP server process, chosen by the server that received the tool call and passed through the relay unchanged. The extension keeps the pinned tab per session.
   - Results may carry `"isError":true`, for example when an `act` step failed. The server marks the MCP tool result as an error.
- MAC fields are validated as exactly 64 lowercase hex characters before any comparison. A malformed hello is denied, never thrown.

## Limits
- Unauthenticated sockets are closed after 3000 ms. Any message over 4096 bytes before auth closes the socket. There is no global lockout: a 256-bit key can't be guessed, and a lockout would only let a local process block the real extension.
- `maxPayload` is 20 MiB. At most 16 open connections.
- The `Host` header must be `127.0.0.1:<port>` or `localhost:<port>`.
- Every socket and the server have an `error` listener, so a bad frame never crashes the process.
- One extension connection at a time. When a new authenticated ext replaces the old one, every pending request on the old socket is rejected right away.

## Upload
- Server side, before reading anything:
  - `LEANTAB_UPLOAD_ROOTS` must be set: absolute directories separated by `path.delimiter`. If it isn't, upload is disabled.
  - The path must be absolute. Take its realpath, which must be inside a root.
  - Reject UNC paths (`\\server\...`) and device paths (`\\.\`, `\\?\`). Reject any path segment starting with `.`, as well as `.env*` files and `AppData`.
  - It must be a regular file (`stat`) of 10 MB or less. Only then read it.
- The server opens the file once and reads it from that handle. It checks the handle with fstat: a regular file, at most 10 MB, and not hard-linked (nlink 1).
- Server→ext args: `{ref, tab, session, name, mime, data:"<base64>"}`.
- Before touching the page, the extension opens an approval window showing:
  - the file name and size, computed by the extension from the data;
  - the destination origin, meaning the origin of the frame that holds `ref`, or "sandboxed/opaque frame" when it has none.
- The approval page accepts only trusted clicks (`event.isTrusted`). Agents can never target extension pages: every command refuses tabs whose URL is not http(s) or about:blank.

  The user must click Allow. Deny, closing the window or 60 s without an answer all cancel the upload with the error "upload denied by user".
- Trusted origins: the approval window has a checkbox "Always allow uploads to <origin>" (only for http(s) origins). A trusted origin skips the window and the output says `auto-approved: <origin> is a trusted site`. The list (`trustedUploadOrigins` in extension storage) is set only by the user, from the approval window and the popup. Match is the exact origin, and sandboxed/opaque frames always ask. The server folder rules still apply, and no command can read or change the list.
