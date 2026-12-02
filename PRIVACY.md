# LeanTab privacy policy

Last updated: November 30, 2026

LeanTab is a Chrome extension and a local MCP server made by Alex Estrella. It lets an AI agent that **you** run read and operate web pages in your own browser.

## What LeanTab handles
To do its job, LeanTab reads the content of pages you let it access: text, form fields and their values, links, page titles and URLs. It can also take a screenshot of the visible tab when your agent asks for one. If you approve an upload, it also handles the file you chose.

## Where that data goes
- The extension sends page content only to the LeanTab server on **your own computer** (`127.0.0.1`), over a connection protected by your pairing code.
- The server passes it to the AI client you connected (for example Claude Code or Claude Desktop). That client may send it to its AI model provider under that provider's own terms. That is your choice and your account.
- **LeanTab itself has no servers.** The developer receives nothing: no page content, no browsing history, no analytics, no tracking and no accounts.

## What LeanTab stores
Only in your browser's local extension storage: the pairing code, the port number, your settings, and a count of agent actions with the date of the first one (used only to decide when the popup shows a "support LeanTab" note). On your computer, the server stores its pairing token in your user profile folder. Nothing is synced or shared.

## Protecting sensitive data
In text views, password, card, one-time-code and similar fields are masked before page content reaches your agent. Detection is best effort, and screenshots show the screen as it is. Query strings are removed from the URLs LeanTab reports. File uploads need folders you allow in advance, plus a real click on Allow for each upload.

## Selling and sharing
LeanTab does not sell, rent or share data with anyone, and does not use it for advertising, credit decisions or any purpose other than the feature you are using.

## Contact
Alex Estrella: alexanderestrella23@gmail.com
