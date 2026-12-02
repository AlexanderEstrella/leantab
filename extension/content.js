// LeanTab content script. Injected on demand by the background worker into
// EVERY frame of the target tab (idempotent), including cross-origin and
// about:blank frames, so nothing is hidden behind iframes.
// Produces a compact, line-based snapshot with stable element refs.
(() => {
  if (window.__leantab && chrome.runtime?.id) return; // a copy orphaned by an extension update has a dead runtime and is replaced
  window.__leantab = true;

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE', 'CANVAS', 'VIDEO', 'AUDIO', 'MAP', 'OBJECT', 'EMBED']);
  const BLOCK = new Set(['block', 'flex', 'grid', 'table', 'table-row', 'list-item', 'table-caption', 'flow-root', 'table-row-group', 'table-header-group', 'table-footer-group']);
  const ROLE_KIND = {
    button: 'btn', link: 'link', checkbox: 'check', radio: 'radio', tab: 'tab', menuitem: 'menu',
    menuitemcheckbox: 'menu', menuitemradio: 'menu', option: 'option', switch: 'check', combobox: 'combo',
    textbox: 'input', searchbox: 'input', slider: 'slider', spinbutton: 'input', treeitem: 'tree'
  };
  const INTERACTIVE_SEL = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[onclick],[contenteditable=""],[contenteditable=true]';
  const GROUP_ROLES = { dialog: 'dialog', alertdialog: 'dialog', navigation: 'nav', tablist: 'tabs', menu: 'menu', menubar: 'menu', form: 'form', search: 'form' };

  const S = { refs: new Map(), ids: new WeakMap(), sig: new Map(), n: 0, fid: 0 };

  // ---------- helpers ----------
  // Page text must not be able to imitate LeanTab's own [ref kind "name"] syntax, so brackets are swapped for look-alikes.
  const defang = (s) => String(s).replace(/\[/g, '‹').replace(/\]/g, '›');
  const clean = (s, max = 80) => {
    // form.id / form.name can be a child <input name="id"> (old.reddit does this), so ignore anything that isn't a string
    s = defang((typeof s === 'string' ? s : '').replace(/\s+/g, ' ').trim());
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  };
  // Open and closed shadow roots alike (sites such as Reddit keep visible labels in closed ones); chrome.dom is content-script only.
  const shadowOf = (el) => { try { return el.shadowRoot || globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) || null; } catch { return null; } };
  // a cut-off line says how much is missing
  const cap = (s, max) => (s.length > max ? `${s.slice(0, max)}…(+${s.length - max} chars)` : s);
  // page text must not start a line that looks like a heading (#) or alert (!)
  const lineSafe = (s) => (/^[#!]/.test(s) ? ` ${s}` : s);
  const q = (s) => s.replace(/"/g, "'");
  // "Customer ID | [e5 input "Customer ID"]" -> "Customer ID | [e5 input]"
  const dedupe = (s) => s.replace(/(^|\| |\] )([^|[\]]{1,60}?)[:*\s]*( \| )?\[((?:f\d+)?e\d+ \w+) "([^"]*)"/g, (m, a, label, sep, tok, name) =>
    label.trim().toLowerCase() === name.trim().toLowerCase() ? `${a}${label}${sep || ' '}[${tok}` : m);
  const refName = (n) => (S.fid ? `f${S.fid}e${n}` : `e${n}`);

  // ---------- privacy ----------
  // Field values that look secret are never shown.
  // whole tokens only, so "shipping" or "typing" are not masked; camelCase is split first
  const SECRET_NAME = /(^|[^a-z0-9])(card|cc|cvv|cvc|csc|ssn|otp|pin|passcode|iban|routing|social|password|passwd|pwd|secret|token|apikey|api_key|cardnumber|ccnum)([^a-z0-9]|$)|account.?num/;
  const secretName = (v) => SECRET_NAME.test(String(v).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
  const SECRET_AUTOCOMPLETE = /cc-number|cc-csc|cc-exp|one-time-code|current-password|new-password/i;
  const MASK = '•••';
  const pwSeen = new WeakSet(); // fields seen as type=password stay masked even if the page flips them to text
  function isSecret(el) {
    if ((el.type || '').toLowerCase() === 'password') pwSeen.add(el);
    if (pwSeen.has(el)) return true;
    if (SECRET_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '')) return true;
    try {
      const ts = getComputedStyle(el).getPropertyValue('-webkit-text-security');
      if (ts && ts !== 'none') return true;
    } catch (e) {}
    const labels = el.labels ? [...el.labels].map((l) => l.textContent).join(' ') : '';
    return [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), labels].some((v) => v && secretName(v));
  }

  // What a human cannot see. 'box': the element and everything in it is hidden (controls inside are still
  // listed, see walk). 'text': only the element's own text is hidden (its children may restyle themselves).
  const TRANSPARENT = /^rgba\(\s*[^,]+,[^,]+,[^,]+,\s*0(?:\.0+)?\s*\)$|\/\s*0(?:\.0+)?%?\s*\)$/;
  const CLIP_RECT = /^rect\(\s*(?:0|1)(?:px)?[,\s]+(?:0|1)(?:px)?[,\s]+(?:0|1)(?:px)?[,\s]+(?:0|1)(?:px)?\s*\)$/;
  const CLIP_PATH = /^(?:inset\(\s*(?:50|100)%\s*(?:round[^)]*)?\)|circle\(\s*0(?:px|%)?\s*(?:at[^)]*)?\)|polygon\(\s*0(?:px|%)?\s+0(?:px|%)?\s*,\s*0(?:px|%)?\s+0)/;
  const CONTROLS = 'input,select,textarea,button,a[href]';
  function hiddenStyle(cs, r) {
    if (+cs.opacity < 0.1 || ((r.width <= 1 || r.height <= 1) && cs.overflow.includes('hidden'))) return 'box';
    const pos = cs.position;
    if (CLIP_PATH.test(cs.clipPath || '')) return 'box';
    if (pos === 'absolute' || pos === 'fixed') {
      if (CLIP_RECT.test(cs.clip || '')) return 'box';
      const sx = pos === 'absolute' ? window.scrollX : 0, sy = pos === 'absolute' ? window.scrollY : 0;
      if (r.right + sx < 0 || r.bottom + sy < 0 || r.left + sx > 10000) return 'box'; // parked far off-screen
    }
    if (parseFloat(cs.fontSize) < 4 || parseFloat(cs.textIndent) < -999 || TRANSPARENT.test(cs.color) || TRANSPARENT.test(cs.webkitTextFillColor || '')) return 'text';
    return '';
  }

  // kinds whose name is what the control is (not its typed content), so a changed name means a different control
  const SIGNED = new Set(['btn', 'link', 'menu', 'click', 'check', 'radio']);
  // the row a control sits in, so a reordered list can't swap row 3's Delete for row 4's; digits are dropped so
  // ticking timestamps, counts and prices in the row don't count as a change, unless a sibling row has the same
  // text without digits (two orders for one ticker): then the digits are what tells them apart, so they are kept
  const ROW = 'tr,li,[role=row],[role=listitem]';
  const rowOf = (el, memo = new Map()) => {
    const row = el.closest?.(ROW);
    if (!row) return '';
    const flat = (r) => memo.get(r) ?? (memo.set(r, clean(r.innerText?.replace(/\d+/g, '#'), 120)), memo.get(r));
    const twin = [...(row.parentElement?.children || [])].some((o) => o !== row && o.matches(ROW) && flat(o) === flat(row));
    return twin ? clean(row.innerText, 120) : flat(row);
  };
  function refOf(el) {
    let n = S.ids.get(el);
    if (!n || S.refs.get(n) !== el) {
      n = ++S.n;
      S.refs.set(n, el);
      S.ids.set(el, n);
    }
    return refName(n);
  }
  function byRef(ref) {
    const m = /e(\d+)$/.exec(ref || '');
    const el = m && S.refs.get(+m[1]);
    return el && el.isConnected ? el : null;
  }
  function prune() {
    for (const [n, el] of S.refs) if (!el.isConnected) { S.refs.delete(n); S.sig.delete(n); }
  }

  function myIndexInParent() {
    try {
      if (window.parent === window) return -1;
      const fr = window.parent.frames;
      for (let i = 0; i < fr.length; i++) if (fr[i] === window) return i;
    } catch (e) {}
    return -1;
  }

  function kindOf(el, cs, parentPointer) {
    const tag = el.tagName;
    const role = el.getAttribute('role');
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'btn';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'hidden') return null;
      if (t === 'password') pwSeen.add(el);
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'btn';
      if (t === 'checkbox') return 'check';
      if (t === 'radio') return 'radio';
      if (t === 'file') return 'file';
      return 'input';
    }
    if (tag === 'SELECT') return 'select';
    if (tag === 'TEXTAREA') return 'text';
    if (role && ROLE_KIND[role]) return ROLE_KIND[role];
    if (el.isContentEditable && el.hasAttribute('contenteditable')) return 'edit';
    if (el.hasAttribute('onclick') || el.hasAttribute('ng-click') || el.hasAttribute('data-action')) return 'click';
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0 && tag !== 'DIV' && tag !== 'BODY') return 'click';
    if (cs && cs.cursor === 'pointer' && !parentPointer) return 'click';
    return null;
  }

  function nearbyLabel(el) {
    const td = el.closest('td,th');
    if (td) {
      let p = td.previousElementSibling;
      while (p) {
        const t = clean(p.innerText, 60);
        if (t) return t;
        p = p.previousElementSibling;
      }
    }
    let n = el.previousSibling, hops = 0;
    while (n && hops < 4) {
      const t = clean(n.nodeType === 1 ? n.innerText : n.textContent, 60);
      if (t) return t;
      n = n.previousSibling; hops++;
    }
    return '';
  }

  // Visible text wins; aria-label, title, alt and placeholder only name an element that shows no text.
  // A symbol-only text (no letter or digit, like an X icon) yields to aria-label or title.
  // Fields are named by their label, aria-labelledby, aria-label, placeholder, title; nearby text is the last resort
  // (never for a file input: a heading before it is not its name).
  function nameOf(el, k) {
    const lb = el.getAttribute('aria-labelledby');
    const lbText = lb && lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
    // a label that wraps its field would otherwise include the field's own text (for example a select's options)
    const ownText = (l) => { const c = l.cloneNode(true); c.querySelectorAll('input,select,textarea,button').forEach((x) => x.remove()); return c.textContent.trim(); };
    const labels = el.labels && [...el.labels].map(ownText).join(' ');
    const field =['input', 'file', 'select', 'text', 'check', 'radio', 'combo'].includes(k);
    const sub = (sel, attr) => (field ? '' : el.querySelector?.(sel)?.getAttribute(attr));
    const text = el.tagName === 'INPUT' ? el.value : el.innerText;
    // a role=radio/checkbox element (not a real <input>) carries its label inside itself, often in a shadow root
    const ownLabel = (k === 'check' || k === 'radio') && el.tagName !== 'INPUT' ? deepText(el) : '';
    const cands = field ? [
      labels, lbText, el.getAttribute('aria-label'), ownLabel, el.getAttribute('placeholder'), el.title,
      k === 'file' ? '' : nearbyLabel(el), el.getAttribute('alt'), shadowHostName(el), el.name, el.id
    ] : [
      lbText, labels,
      /[\p{L}\p{N}]/u.test(text || '') ? text : el.getAttribute('aria-label') || el.title || text,
      el.getAttribute('aria-label'), el.title, el.getAttribute('alt'), el.getAttribute('placeholder'),
      sub('img[alt]', 'alt'), sub('[title]', 'title'), el.name, el.id
    ];
    for (const c of cands) { const t = clean(c); if (t) return t; }
    return '';
  }

  // text of an element including its open and closed shadow roots (innerText stops at a shadow boundary)
  function deepText(el, out = [], budget = { n: 200 }) {
    for (const c of [...(shadowOf(el)?.childNodes || []), ...el.childNodes]) {
      if (--budget.n < 0) break;
      if (c.nodeType === 3) out.push(c.textContent);
      else if (c.nodeType === 1 && !['STYLE', 'SCRIPT', 'SLOT'].includes(c.tagName)) deepText(c, out, budget);
    }
    return out.join(' ');
  }

  // A field inside a web component's shadow root (e.g. <x-radio><span>Showcase</span></x-radio>) is often named only
  // by what the page put in the host: its aria-label, its label, or its own light-DOM text shown through a <slot>.
  function shadowHostName(el) {
    const root = el.getRootNode?.();
    if (!(root instanceof ShadowRoot)) return '';
    const h = root.host;
    const slotted = [...root.querySelectorAll('slot')].flatMap((s) => s.assignedNodes({ flatten: true })).map((n) => n.textContent).join(' ');
    return h.getAttribute('aria-label') || (h.labels && [...h.labels].map((l) => l.textContent).join(' ')) || slotted || h.textContent || '';
  }

  // the file input a <label> controls or contains, if a person cannot see it
  function hiddenFileInput(label) {
    const c = label.control;
    const f = c && c.matches('input[type=file]') ? c : label.querySelector('input[type=file]');
    return f && (!f.getClientRects().length || getComputedStyle(f).visibility === 'hidden') ? f : null;
  }

  function stateOf(el, k, mode) {
    let s = '';
    if (k === 'input' || k === 'text' || k === 'combo' || k === 'edit') {
      let v = k === 'edit' ? el.innerText : el.value;
      if (v) s += isSecret(el) ? ` ="${MASK}"` : ` ="${q(clean(v, 40))}"`;
    } else if (k === 'select') {
      const opt = el.options[el.selectedIndex];
      if (opt) s += ` ="${q(clean(opt.text, 40))}"`;
      if (mode === 'full') {
        const n = el.options.length;
        s += n <= 12 ? ` opts:${[...el.options].map((o) => clean(o.text, 25)).join(' / ')}` : ` (${n} opts)`;
      }
    } else if (k === 'check' || k === 'radio') {
      const on = el.tagName === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
      s += on ? ' on' : ' off';
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' disabled';
    if (el.readOnly) s += ' ro';
    if (el.required || el.getAttribute('aria-required') === 'true') s += ' req';
    const ex = el.getAttribute('aria-expanded');
    if (ex) s += ex === 'true' ? ' open' : ' closed';
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) s += ' current';
    return s;
  }

  function visibleBox(el, cs, r) {
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (cs.display === 'contents') return true;
    if (+cs.opacity === 0 && el.tagName !== 'INPUT') return false;
    if (r.width === 0 && r.height === 0 && cs.overflow !== 'visible') return false;
    return true;
  }

  // ---------- walker ----------
  class Walker {
    constructor(opts, inline = false) {
      this.o = opts;
      this.mode = opts.mode || 'full';
      this.inline = inline;
      this.items = [];
      this.seg = [];
      this.prefix = '';
      this.frameEls = inline ? [] : [...document.querySelectorAll('iframe,frame')];
      this.hideCache = new WeakMap();
      this.rowMemo = new Map();
    }
    push(s) { if (s) this.seg.push(s); }
    flush(d) {
      if (this.inline || !this.seg.length) return;
      let s = this.seg.join(' ').replace(/\s+/g, ' ').replace(/(\s*\|\s*)+/g, ' | ').replace(/^\s*\|\s*|\s*\|\s*$/g, '').trim();
      this.seg = [];
      if (!s) return;
      s = lineSafe(this.prefix + dedupe(cap(s, this.o.lineMax || 400)));
      this.prefix = '';
      const last = this.items[this.items.length - 1];
      if (last && last.s === s) return;
      this.items.push({ d, s });
    }
    line(d, s) { this.flush(d); this.items.push({ d, s }); }
    text() { return this.seg.join(' ').replace(/\s+/g, ' ').replace(/(\s*\|\s*)+/g, ' | ').trim(); }

    token(el, k) {
      const name = nameOf(el, k);
      if (this.mode === 'text') {
        if (k === 'check' || k === 'radio') this.push(stateOf(el, k, 'text').includes(' on') ? '[x]' : '[ ]');
        else if (['input', 'text', 'combo', 'edit'].includes(k)) this.push(defang((isSecret(el) ? MASK : k === 'edit' ? el.innerText : el.value) || '(empty)'));
        else if (k === 'select') this.push(defang(el.options[el.selectedIndex]?.text || '(empty)'));
        else if (name) this.push(name);
        return;
      }
      const ref = refOf(el);
      // remember what a clickable ref was called, so act can refuse it if a redraw reused the node for another control
      if (SIGNED.has(k)) S.sig.set(S.ids.get(el), { k, name, row: rowOf(el, this.rowMemo) });
      // drop the name if the line already shows it as a label right before
      const prev = clean((this.seg[this.seg.length - 1] || '').replace(/[:*|]+\s*$/, ''));
      const showName = name && prev.toLowerCase() !== name.toLowerCase();
      this.push(`[${ref} ${k}${showName ? ` "${q(name)}"` : ''}${stateOf(el, k, this.mode)}]`);
    }

    walkChildren(el, d, ptr) {
      const sr = shadowOf(el);
      if (sr) for (const c of sr.childNodes) this.walk(c, d, ptr);
      for (const c of el.childNodes) this.walk(c, d, ptr);
    }

    walk(node, d, parentPointer) {
      if (node.nodeType === 3) {
        const t = node.textContent;
        if (!t || !t.trim()) return;
        const p = node.parentElement || node.parentNode?.host;
        if (p) {
          let h = this.hideCache.get(p);
          if (h === undefined) { h = hiddenStyle(getComputedStyle(p), p.getBoundingClientRect()) !== ''; this.hideCache.set(p, h); }
          if (h) return;
        }
        this.push(defang(t));
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = el.tagName;
      if (SKIP.has(tag)) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      if (el instanceof SVGElement) return;
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (!visibleBox(el, cs, rect)) return;
      if (hiddenStyle(cs, rect) === 'box' && !el.matches(CONTROLS)) {
        // a hidden container: drop its text, but still list the controls inside it
        for (const c of el.querySelectorAll(CONTROLS)) if (c.getClientRects().length) this.walk(c, d, false);
        return;
      }
      const pointer = cs.cursor === 'pointer';

      if (tag === 'IFRAME' || tag === 'FRAME') {
        if (this.inline) { this.push('[frame]'); return; }
        this.flush(d);
        this.items.push({ d, frame: this.frameEls.indexOf(el), name: clean(el.title || el.name || el.id, 40) });
        return;
      }
      if (tag === 'BR') { this.flush(d); return; }

      // headings
      if (/^H[1-6]$/.test(tag) && !this.inline) {
        const t = inlineText(el, this.o);
        if (t) this.line(d, '#'.repeat(+tag[1]) + ' ' + cap(t, this.o.lineMax || 400));
        return;
      }

      // data tables
      const role = el.getAttribute('role');
      if (!this.inline && isDataTable(el)) { this.flush(d); renderTable(this, el, d); return; }

      // a label whose file input is hidden is the control a person clicks (upload works on the label)
      if (tag === 'LABEL' && hiddenFileInput(el)) { this.token(el, 'btn'); return; }

      // interactive
      const k = this.mode === 'interactive' && tag === 'A' && el.hasAttribute('href') && isProseLink(el) ? null : kindOf(el, cs, parentPointer);
      if (k) {
        const heuristic = k === 'click' || k === 'tree' || k === 'option';
        const big = heuristic && (el.querySelector(INTERACTIVE_SEL) || (el.innerText || '').length > 120);
        if (!big) {
          this.token(el, k);
          if (!['input', 'select', 'text', 'check', 'radio', 'combo', 'edit'].includes(k) && el.querySelector(INTERACTIVE_SEL)) this.walkChildren(el, d, true);
          return;
        }
      }

      if (tag === 'IMG') return; // alt text is only used to name controls (see nameOf)

      // semantic groups
      let group = null;
      if (tag === 'FORM') group = 'form';
      else if (tag === 'FIELDSET') group = 'fieldset';
      else if (tag === 'DIALOG') group = 'dialog';
      else if (tag === 'NAV') group = 'nav';
      else if (role && GROUP_ROLES[role]) group = GROUP_ROLES[role];
      const isList = tag === 'UL' || tag === 'OL' || group === 'nav' || group === 'menu' || (this.mode === 'interactive' && mostlyLinks(el));

      if (group && !this.inline) {
        this.flush(d);
        let label = '';
        if (group === 'fieldset') label = el.querySelector(':scope > legend')?.innerText || label;
        if (group === 'dialog') label = el.querySelector('h1,h2,h3,[class*=title]')?.innerText || '';
        if (group === 'form') label = el.getAttribute('name') || el.id || '';
        this.items.push({ d, s: `${group === 'dialog' ? '!! ' : ''}[${group}${label ? ` "${q(clean(label, 50))}"` : ''}]` });
        this.walkListish(el, d + 1, pointer, isList);
        this.flush(d + 1);
        return;
      }
      if (isList && !this.inline) {
        this.flush(d);
        this.walkListish(el, d, pointer, true);
        this.flush(d);
        return;
      }

      if (tag === 'LI' && !this.inline) {
        this.flush(d);
        this.prefix = '- ';
        this.walkChildren(el, d, pointer);
        this.flush(d);
        this.prefix = '';
        return;
      }

      const block = BLOCK.has(cs.display);
      if (cs.display === 'table-cell' && el.previousElementSibling) this.push('|');
      if (block) this.flush(d);
      this.walkChildren(el, d, pointer);
      if (block) this.flush(d);
    }

    walkListish(el, d, ptr, capped) {
      const drill = this.mode === 'interactive' && this.o.scope && byRef(this.o.scope) === el; // scope=<ref> of a list shows all of it
      const cap = drill ? 0 : this.o.listCap ?? 30;
      if (!capped || !cap) return this.walkChildren(el, d, ptr);
      const rows = this.mode === 'interactive' && mostlyLinks(el); // bare links: one line each, so the cap counts them
      const before = this.items.length;
      const kids = [...(shadowOf(el)?.childNodes || []), ...el.childNodes];
      for (let i = 0; i < kids.length; i++) {
        this.walk(kids[i], d, ptr);
        if (rows) this.flush(d);
        if (this.items.length - before >= cap) {
          const rest = kids.slice(i + 1).filter((n) => n.nodeType === 1).length;
          this.flush(d);
          if (rest) this.items.push({ d, s: this.mode === 'interactive' ? `… +${rest} more links (find "<text>" or snapshot scope=${refOf(el)})` : `… +${rest} more (use find)` });
          return;
        }
      }
    }
  }

  function inlineText(el, o) {
    const w = new Walker(o, true);
    w.walkChildren(el, 0, false);
    return w.text();
  }

  // ---------- tables ----------
  function tableRows(t) {
    let rows = [];
    if (t.tagName === 'TABLE') {
      rows = [...t.rows].map((r) => ({ el: r, cells: [...r.cells], head: r.parentElement?.tagName === 'THEAD' || ([...r.cells].length > 0 && [...r.cells].every((c) => c.tagName === 'TH')) }));
    } else {
      const own = (n) => n.closest('[role=table],[role=grid],[role=treegrid]') === t;
      rows = [...t.querySelectorAll('[role=row]')].filter(own).map((r) => {
        const cells = [...r.querySelectorAll('[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]')].filter((c) => c.closest('[role=row]') === r);
        return { el: r, cells, head: cells.length > 0 && cells.every((c) => c.getAttribute('role') === 'columnheader') };
      });
    }
    return rows.filter((r) => r.cells.length && r.el.getClientRects().length);
  }

  function isDataTable(el) {
    const role = el.getAttribute('role');
    if (role === 'table' || role === 'grid' || role === 'treegrid') return true;
    if (el.tagName !== 'TABLE' || role === 'presentation' || role === 'none') return false;
    if (el.querySelector('table')) return false; // nested tables => layout
    if (el.tHead || el.querySelector('th') || el.caption) return true;
    const rows = el.rows;
    if (rows.length < 3) return false;
    const c = rows[0].cells.length;
    if (c < 2) return false;
    const sample = [...rows].slice(0, 6);
    if (!sample.every((r) => r.cells.length === c)) return false;
    // layout tables hold form fields in most rows; data tables mostly hold short text
    const fields = el.querySelectorAll('input:not([type=hidden]),select,textarea').length;
    return fields * 2 < rows.length;
  }

  // interactive mode: an inline link inside running text is not a control to act on (find still returns it)
  function isProseLink(a) {
    if (a.closest('nav,header,footer,[role=navigation],[role=menu],[role=menubar],[role=tab],[role=toolbar],[role=button]')) return false;
    if (/btn|button/i.test(a.getAttribute('class') || '') || getComputedStyle(a).display !== 'inline') return false;
    if (a.closest('h1,h2,h3,h4,h5,h6')) return false; // a heading link (search result or card title) is a control
    const b = a.closest('p,li,td,blockquote,dd,figcaption');
    if (!b || (b.tagName === 'LI' && !b.closest('article,main,[role=main]'))) return false;
    if (b.tagName !== 'P' && b.querySelector('a[href]') === a) return false; // a list item's or cell's first link is its main action
    if (b.tagName === 'TD' && !isDataTable(b.closest('table'))) return false;
    let n = b.textContent.length; // text around the links must be more than a label
    for (const l of b.querySelectorAll('a[href]')) n -= l.textContent.length;
    return n > 80;
  }

  // an element whose children are mostly standalone links (a link row or menu without ul/nav; not a paragraph of prose links)
  const mostlyLinks = (el) => el.children.length > 8 && [...el.children].filter((c) => c.tagName === 'A' && !isProseLink(c)).length > el.children.length * 0.7;

  // a cell holding a control keeps its [ref ...] token whole; page text cannot contain '[' (see defang)
  function cellText(cell, o) {
    const t = inlineText(cell, o);
    return t.includes('[') ? t : cap(t, 200);
  }

  function renderTable(w, t, d, uncapped) {
    const o = w.o;
    const rows = tableRows(t);
    if (!rows.length) return;
    const head = rows.filter((r) => r.head);
    const body = rows.filter((r) => !r.head);
    const cols = Math.max(...rows.map((r) => r.cells.length));
    const label = clean(t.caption?.innerText || t.id || '', 50);
    const ref = w.mode === 'text' ? 'table' : `table ${refOf(t)}`;
    w.items.push({ d, s: `[${ref}${label ? ` "${q(label)}"` : ''} ${body.length}r x ${cols}c]` });
    if (head.length) w.items.push({ d: d + 1, s: lineSafe(head.map((r) => r.cells.map((c) => cellText(c, o)).join(' | ')).join(' / ')) });
    const max = uncapped ? Infinity : (o.maxRows ?? 20);
    let shown = 0;
    for (const r of body) {
      if (shown >= max) break;
      const s = dedupe(r.cells.map((c) => cellText(c, o)).join(' | '));
      if (!s.replace(/[|\s]/g, '')) continue;
      if (w.mode === 'interactive' && !s.includes('[')) continue;
      w.items.push({ d: d + 1, s: lineSafe(s) });
      shown++;
    }
    const rest = body.length - shown;
    if (rest > 0) w.items.push({ d: d + 1, s: `… +${rest} rows (table ref=${refOf(t)} offset=${shown})` });
  }

  // ---------- snapshot / alerts ----------
  function alerts() {
    const out = [];
    const sel = '[role=alert],[role=status],[aria-live=assertive],[class*=error i],[class*=alert i],[class*=warning i],[id*=error i],[class*=message i],[class*=notif i],[class*=toast i]';
    for (const el of document.querySelectorAll(sel)) {
      if (out.length >= 5) break;
      if (!el.getClientRects().length) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (hiddenStyle(cs, el.getBoundingClientRect()) || el.closest('[aria-hidden=true]')) continue;
      const t = clean(el.innerText, 200);
      if (!t || t.length < 3 || out.some((x) => x.includes(t) || t.includes(x))) continue;
      if (el.querySelector('input,select,textarea,table')) continue;
      out.push(t);
    }
    return out;
  }

  function snapshot(opts) {
    prune();
    const w = new Walker(opts);
    const root = opts.scope ? byRef(opts.scope) : document.body || document.documentElement;
    if (!root) return { items: [], error: opts.scope ? 'stale or unknown ref' : 'no body' };
    if (opts.scope && isDataTable(root)) renderTable(w, root, 0);
    else w.walk(root, 0, false);
    w.flush(0);
    if (w.mode === 'interactive') w.items = w.items.filter((it) => it.frame !== undefined || /\[(?:f\d+)?e\d+ |^#|^!!|^…|^\[(form|nav|dialog|tabs|menu|fieldset|table)/.test(it.s));
    return {
      items: w.items,
      title: clean(document.title, 50),
      idx: myIndexInParent(),
      hidden: window !== window.top && (window.innerWidth === 0 || window.innerHeight === 0), // the top page is never an invisible frame (a minimized window has no size)
      alerts: opts.mode === 'text' ? [] : alerts()
    };
  }

  // plain, case-insensitive text only: a page-side regex cannot be interrupted and could freeze the tab
  function find(opts) {
    const qy = String(opts.query || '');
    if (/^\/.+\/[a-z]*$/.test(qy)) return { error: 'regex is not supported; search for plain text' };
    const needle = qy.toLowerCase();
    const w = new Walker({ mode: 'full', listCap: 0, maxRows: Infinity });
    w.walk(document.body || document.documentElement, 0, false);
    w.flush(0);
    const hits = [];
    let ctx = '';
    for (const it of w.items) {
      if (it.frame !== undefined) continue;
      if (/^#|^\[table|^\[form|^!!|^\[fieldset/.test(it.s)) ctx = it.s;
      if (it.s.toLowerCase().includes(needle)) {
        hits.push(ctx && ctx !== it.s ? `${ctx.slice(0, 60)} > ${it.s}` : it.s);
        if (hits.length >= (opts.limit || 25)) break;
      }
    }
    return { hits };
  }

  function table(opts) {
    const t = byRef(opts.ref);
    if (!t) return { error: 'stale or unknown ref; take a new snapshot' };
    const tbl = isDataTable(t) ? t : t.closest('table,[role=table],[role=grid],[role=treegrid]');
    if (!tbl) return { error: 'ref is not a table' };
    const o = { mode: opts.refs ? 'full' : 'text' };
    const rows = tableRows(tbl);
    const head = rows.filter((r) => r.head).map((r) => r.cells.map((c) => cellText(c, o)));
    const body = rows.filter((r) => !r.head);
    const off = opts.offset || 0, lim = opts.limit || 200;
    const data = body.slice(off, off + lim).map((r) => r.cells.map((c) => cellText(c, o)));
    return { header: head[head.length - 1] || null, rows: data, total: body.length, offset: off };
  }

  // ---------- actions ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function mouse(el, type) {
    const r = el.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { ...init, pointerId: 1, isPrimary: true }));
  }
  function click(el) {
    for (const t of ['pointerover', 'mouseover', 'pointerdown', 'mousedown']) mouse(el, t);
    if (el.focus) el.focus({ preventScroll: true });
    for (const t of ['pointerup', 'mouseup']) mouse(el, t);
    el.click();
  }
  function setValue(el, v) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  }
  const KEYCODES = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Delete: 46, Space: 32, Home: 36, End: 35, PageDown: 34, PageUp: 33 };
  function key(el, k, type) {
    const kc = KEYCODES[k] || (k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0);
    const ev = new KeyboardEvent(type, { key: k === 'Space' ? ' ' : k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, keyCode: kc, which: kc, charCode: type === 'keypress' ? (k.length === 1 ? k.charCodeAt(0) : kc) : 0, bubbles: true, cancelable: true, composed: true });
    return el.dispatchEvent(ev);
  }
  function fire(el, type) { el.dispatchEvent(new Event(type, { bubbles: true })); }

  // A ref can be a wrapper such as <div role=combobox> around the real input; fill and type go to the field inside it.
  const TEXT_FIELD = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]),textarea,[contenteditable]:not([contenteditable=false])';
  function textTarget(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable) return el;
    return el.querySelector(TEXT_FIELD) || shadowOf(el)?.querySelector(TEXT_FIELD) || null;
  }
  function fill(el, v) {
    el.focus?.();
    if (el.isContentEditable) {
      document.execCommand('selectAll', false);
      document.execCommand('insertText', false, v);
    } else {
      setValue(el, v);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v }));
    }
    fire(el, 'change');
    el.blur?.(); // some editors (Instagram captions) only commit the value when the field loses focus
    lastFilled = el;
  }
  async function typeText(el, v) {
    el.focus?.();
    if (!el.isContentEditable) setValue(el, '');
    for (const ch of v) {
      key(el, ch, 'keydown');
      key(el, ch, 'keypress');
      if (el.isContentEditable) document.execCommand('insertText', false, ch);
      else setValue(el, el.value + ch);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      key(el, ch, 'keyup');
      await sleep(15);
    }
  }
  function focusables() {
    return [...document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[tabindex]:not([tabindex="-1"])')].filter((e) => !e.disabled && e.getClientRects().length);
  }
  let lastFilled = null; // fill blurs, so a press with no ref goes back to the field just filled (fill search, press Enter)
  function press(el, k) {
    if (!el && (!document.activeElement || document.activeElement === document.body) && lastFilled?.isConnected) { el = lastFilled; el.focus?.(); }
    const target = el || document.activeElement || document.body;
    const ok = key(target, k, 'keydown');
    if (k.length === 1 || k === 'Enter') key(target, k, 'keypress');
    key(target, k, 'keyup');
    if (!ok) return;
    if (k === 'Tab') {
      fire(target, 'change');
      const f = focusables();
      const i = f.indexOf(target);
      f[(i + 1) % f.length]?.focus();
    } else if (k === 'Enter' && target.form && target.tagName === 'INPUT') {
      target.form.requestSubmit ? target.form.requestSubmit() : target.form.submit();
    }
  }
  function selectOpt(el, v) {
    if (el.tagName !== 'SELECT') { click(el); return { note: 'not a <select>; clicked it instead, then pick the option from the diff' }; }
    const want = String(v ?? '').trim().toLowerCase();
    const opts = [...el.options];
    const o = opts.find((x) => x.value.toLowerCase() === want || x.text.trim().toLowerCase() === want);
    if (!o) return { error: `no option matching "${v}" (exact value or text). Options: ${opts.slice(0, 20).map((x) => x.text.trim()).join(' | ')}${opts.length > 20 ? ` | ... (${opts.length} total)` : ''}` };
    el.focus();
    el.value = o.value;
    fire(el, 'input');
    fire(el, 'change');
    return {};
  }

  function settle(max = 1500, quiet = 250) {
    return new Promise((res) => {
      let t;
      const done = () => { obs.disconnect(); clearTimeout(t); clearTimeout(hard); res(); };
      const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, quiet); });
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      t = setTimeout(done, quiet);
      const hard = setTimeout(done, max);
    });
  }

  async function act(o) {
    const el = o.ref ? byRef(o.ref) : null;
    if (!el && o.ref) return { error: `ref ${o.ref} is stale or unknown; take a new snapshot` };
    const was = el && S.sig.get(S.ids.get(el));
    if (was?.name) {
      const now = nameOf(el, was.k);
      if (now !== was.name) return { error: `ref ${o.ref} was "${q(was.name)}" in your snapshot but is now "${q(now)}" (the page reused it); take a new snapshot` };
      if (rowOf(el) !== was.row) return { error: `ref ${o.ref} "${q(now)}" is now in a different row than in your snapshot (the list changed); take a new snapshot` };
    }
    if (!el && o.action !== 'press' && o.action !== 'scroll') return { error: 'missing ref' };
    el?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    let note = null;
    switch (o.action) {
      case 'click': click(el); break;
      case 'dblclick': click(el); mouse(el, 'dblclick'); break;
      case 'hover': for (const t of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) mouse(el, t); break;
      case 'focus': el.focus(); break;
      case 'fill': case 'clear': case 'type': {
        const t = textTarget(el);
        if (!t) return { error: `${o.ref} is not a text field (no input, textarea or editable element inside it)` };
        if (o.action === 'type') await typeText(t, String(o.value ?? ''));
        else fill(t, o.action === 'clear' ? '' : String(o.value ?? ''));
        break;
      }
      case 'select': { const r = selectOpt(el, o.value); if (r.error) return { error: r.error }; note = r.note || null; break; }
      case 'check': case 'uncheck': {
        const on = el.tagName === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
        if (on !== (o.action === 'check')) click(el);
        break;
      }
      case 'press': press(el, String(o.value || 'Enter')); break;
      case 'scroll': el ? el.scrollIntoView({ block: 'start' }) : window.scrollBy(0, window.innerHeight * 0.9); break;
      default: return { error: `unknown action ${o.action}` };
    }
    await settle(o.settle || 1500);
    return { ok: true, note, state: !el ? '' : el.isConnected ? stateOf(el, kindOf(el, getComputedStyle(el), false) || '', 'full').trim() : 'element gone' };
  }

  // upload: path A sets the file on an <input type=file> the element is, labels, or wraps.
  // Otherwise the element is marked (data-lt-t) and the background worker runs path B in the
  // page's MAIN world, which catches the picker the page opens. uploadNear is the fallback.
  const FILE = 'input[type=file]';
  async function setOn(input, o, how) {
    const dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(o.data), (c) => c.charCodeAt(0))], o.name, { type: o.mime }));
    input.files = dt.files;
    fire(input, 'input');
    fire(input, 'change');
    await settle(1500);
    return { ok: true, note: how };
  }
  async function upload(o) {
    const el = byRef(o.ref);
    if (!el) return { error: `ref ${o.ref} is stale or unknown; take a new snapshot` };
    el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    const own = el.matches(FILE) ? [el] : el.control && el.control.matches?.(FILE) ? [el.control] : [...el.querySelectorAll(FILE)];
    if (own.length === 1) return setOn(own[0], o, 'file set on its file input');
    if (own.length > 1) return { error: `ref ${o.ref} contains ${own.length} file inputs; use a more specific ref` };
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    el.setAttribute('data-lt-t', nonce);
    return { marker: nonce };
  }
  // fallback after path B failed: the nearest ancestor holding exactly one file input; refuse if ambiguous
  async function uploadNear(o) {
    const el = byRef(o.ref);
    if (!el) return { error: `ref ${o.ref} is stale or unknown; take a new snapshot` };
    el.removeAttribute('data-lt-t');
    for (let a = el.parentElement, i = 0; a && i < 6; a = a.parentElement, i++) {
      const found = a.querySelectorAll(FILE);
      if (found.length === 1) return setOn(found[0], o, 'file set on nearby file input (the button did not open a picker)');
      if (found.length > 1) return { error: `the button did not open a picker and ${found.length} file inputs are nearby; give the ref of the right input` };
    }
    return { error: 'no file input found and the page did not try to open a picker' };
  }

  function hasText(o) {
    const t = (document.body?.innerText || '').toLowerCase();
    return { found: t.includes(String(o.text).toLowerCase()) };
  }

  function rect(o) {
    const el = o.ref ? byRef(o.ref) : null;
    if (o.ref && !el) return { error: 'stale ref' };
    if (el) { el.scrollIntoView({ block: 'start', inline: 'nearest' }); const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, dpr: devicePixelRatio }; }
    const f = [...document.querySelectorAll('iframe,frame')][o.childIdx];
    if (!f) return { error: 'frame element not found' };
    const r = f.getBoundingClientRect();
    return { x: r.left + f.clientLeft, y: r.top + f.clientTop, w: r.width, h: r.height, dpr: devicePixelRatio };
  }

  // which frame holds keyboard focus (for press without a ref)
  function focusInfo() {
    const a = document.activeElement;
    const inChild = !!a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME');
    const real = !!a && a !== document.body && a !== document.documentElement && !inChild;
    return { focus: document.hasFocus() && !inChild, active: real };
  }

  const handlers = Object.assign(Object.create(null), { snap: snapshot, find, table, act, upload, uploadNear, hasText, rect, focus: focusInfo, meta: () => ({ title: clean(document.title, 50), idx: myIndexInParent(), hidden: window.innerWidth === 0 || window.innerHeight === 0, w: window.innerWidth, h: window.innerHeight }) });

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    const h = handlers[msg?.cmd];
    if (!h) return false;
    S.fid = msg.fid || 0;
    Promise.resolve()
      .then(() => h(msg.opts || {}))
      .then(reply, (e) => reply({ error: String(e && e.message || e) }));
    return true;
  });
})();
