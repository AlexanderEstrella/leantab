# Chrome Web Store listing: LeanTab

## Name
LeanTab

## Summary (132 characters max)
Let AI agents read and use web pages as compact text, every frame included, instead of screenshots. Pairs with leantab-mcp.

## Category
Developer Tools

## Description
LeanTab lets an AI agent you run, such as Claude Code, Claude Desktop or any MCP client, read and operate web pages in your own Chrome, with your own logins, without screenshots.

Instead of a picture of the page, the agent gets a short structured text view of everything on it: headings, text, tables, buttons and form fields, from every frame, including nested and cross-origin iframes. Each element has a short reference the agent can click or fill. After each action, LeanTab returns only what changed, so the agent knows the result without reading the page again.

Agents get capped text views and per-action diffs instead of screenshots, and can work in web apps whose forms live inside frames.

HOW IT WORKS
• Install this extension and the free leantab-mcp server (npx leantab-mcp).
• Pair them once with a code, then click Allow in the popup.
• Ask your agent to do something on the page you have open.

BUILT TO BE SAFE
• Paired: only the LeanTab server holding your pairing code can connect. Each connection is verified both ways.
• No LeanTab servers: no analytics, no accounts, nothing sent to the author. What your agent reads goes to your AI provider under its terms.
• Idle means idle: nothing is injected into pages until your agent sends a command.
• You approve uploads: every file upload shows the file and destination site and waits for your click.
• Sensitive fields (passwords, card numbers, one-time codes) are masked in text views (best effort; screenshots show the screen as is).
• http(s) pages only. Each agent keeps its own tab, and a ref from a changed page is refused.

LeanTab requires the companion server and an MCP-compatible AI client. It is an independent project by Alex Estrella, not affiliated with Google or Anthropic.

## Single purpose (dashboard field)
Let a local AI agent chosen by the user read and operate the web pages the user chooses, as compact text, through a paired local server.

## Permission justifications
- **scripting**: injects the page reader into the tab the agent is working on, only when the agent sends a command, and briefly installs dialog handling during an action.
- **webNavigation**: lists a tab's frames, including nested and cross-origin iframes, so the agent sees the whole page and refs stay tied to the right document.
- **storage**: saves the pairing code, port and settings locally.
- **alarms**: keeps the connection to the local server alive while the service worker would otherwise sleep.
- **Host access (optional, `<all_urls>`)**: requested at runtime when the user clicks "Allow". The user decides which sites the agent may use, and can narrow this in Chrome's Site access settings.

## Remote code
No remote code. All code ships in the package. The local server sends only data (commands from a fixed set, such as "snapshot" or "click e12"), never code.

## Data usage (Privacy practices tab)
Collected and handled: website content, and web history (the URLs and titles of tabs the agent works in). It is handled locally and passed only to the user's own local server and AI client. Not sold, not used for unrelated purposes, not used for creditworthiness. No data goes to the developer.

## Privacy policy URL
https://github.com/AlexanderEstrella/leantab/blob/main/PRIVACY.md

## Test instructions for reviewers
1. `npx leantab-mcp pair` (Node 18+), then paste the code into the LeanTab popup and click Save, then "Allow LeanTab on all sites".
2. Register the server in any MCP client, for example `claude mcp add leantab -- npx -y leantab-mcp`.
3. Open any web page and ask the agent: "Use LeanTab to snapshot this page." Without the server or pairing, the extension stays idle and shows "off".

## Images needed
- Icon 128x128: extension/icons/icon128.png
- Screenshots: 1280x800, 1 to 5 of them (TODO: capture from real use)
- Small promo tile: 440x280 (TODO)
