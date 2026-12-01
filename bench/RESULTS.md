# What one "look at the page" costs: LeanTab text vs. a screenshot

Measured on 2026-11-30 with `bench/measure.mjs` (LeanTab 0.2.1, Chrome on Windows, browser viewport 1089x883).

**Method**
- LeanTab text: the exact tool output an agent receives, with `maxChars` raised to 60,000 so nothing hides the true size. Tokens are estimated as characters / 4.
- Screenshot: the visible viewport, which is all one screenshot shows. Tokens use Anthropic's published estimate for images: width × height / 750, after scaling the long edge to at most 1568 px.
- These are estimates, not billed token counts. Run the script yourself on your own pages.

| Page | `snapshot mode=interactive` | `snapshot mode=full` | One screenshot (one viewport) |
|---|---|---|---|
| Order form inside a cross-origin iframe (bench demo) | 427 chars ≈ 107 tokens | 534 chars ≈ 134 tokens | ≈ 1,282 tokens |
| npmjs.com package page | 2,391 chars ≈ 598 tokens | 9,825 chars ≈ 2,456 tokens | ≈ 1,282 tokens |
| github.com repository page | 3,936 chars ≈ 984 tokens | 12,367 chars ≈ 3,092 tokens | ≈ 1,282 tokens |
| news.ycombinator.com front page | 6,843 chars ≈ 1,711 tokens | 6,954 chars ≈ 1,739 tokens | ≈ 1,282 tokens |
| en.wikipedia.org "Orlando, Florida" | over 60,000 chars (hit the cap) | over 60,000 chars (hit the cap) | ≈ 1,282 tokens |

After an action, LeanTab returns only what changed. On the demo form, "fill the customer, click Save" returned a 281-character diff (≈ 70 tokens), including the "Order 1042 saved" confirmation. A screenshot agent would need another screenshot (≈ 1,282 tokens) to see the result.

**What this shows, honestly**
- On app-style pages (forms, dashboards, admin screens) a LeanTab view is roughly 10× smaller than one screenshot, it covers frames a screenshot agent can't act inside, and each action's result costs tens of tokens.
- On long reading pages a full text snapshot costs more than one screenshot, though it covers the whole page rather than one screen. There, use `find` or `snapshot scope=<ref>`. The default 15,000-character cap also keeps a single call bounded.
- `mode=interactive` is too large on link-heavy pages like Wikipedia, where thousands of links count as controls. Since 0.2.2 that mode collapses long link lists and skips inline prose links; the numbers above were measured before that change.
