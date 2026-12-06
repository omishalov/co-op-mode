import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { PICTURE_LIMITS } from '../ui/previewPicture.ts';
import { OLD_PREVIEW_COOKIE } from '../compat.ts';

/*
  A door in front of a room's preview, on this computer, so that a person can point at something in the
  running project.

  The project runs in a container and answers on a port Docker picks. The page that shows it is on another
  port, and a browser lets one page look into another only when both come from the same place. So the app
  cannot ask the project's page what was clicked. Instead, the preview is shown through this door: it passes
  everything on to the project unchanged, except that a page of HTML gets one line added, which loads a
  small script. That script does nothing until the page around it asks, and then it says which element the
  person clicked. The project's own files are never changed.

  The door listens on this computer only, and answers only when it is called by this computer's own name,
  so a page somewhere else cannot reach the project through it by pointing a name of its own here.

  When the app was started so that its page can be opened from other devices on the network, the door
  answers there too, so that the person sees the project from the device they are sitting at. Out there it
  wants a key, which only the app's own page is given. The key arrives once in the address, is kept by the
  browser as a cookie that the project's scripts cannot read, and is taken back out of everything that is
  passed on to the project.
*/

/** Where the door serves the script from. A project is unlikely to have a file of this name. */
export const POINT_PATH = '/__co-op-mode_point.js';

/** How a page on another device shows the key the first time, and the cookie its browser then keeps it in. */
export const KEY_PARAM = '__co-op-mode_key';
export const KEY_COOKIE = '__co-op-mode_preview';
/** Whether a cookie is the key, under its name now or the one an earlier build gave it. Neither is passed on to the project. */
const isKeyCookie = (cookie: string): boolean => cookie.startsWith(`${KEY_COOKIE}=`) || cookie.startsWith(`${OLD_PREVIEW_COOKIE}=`);

/** A page of HTML larger than this is passed on as it is, without the script. */
const INJECT_LIMIT = 8 * 1024 * 1024;

/**
 * The part of the script that makes a picture of the page as it is shown, when the page around it asks. A page
 * cannot be photographed from outside its frame, so it copies itself: the document, with what the person typed
 * and where they scrolled, its stylesheets, and its pictures, fonts and canvases turned into data, is drawn as an
 * SVG image onto a canvas. What cannot be copied is not guessed at: a picture or frame it cannot read is covered
 * with stripes and named in `gaps`, and a page whose look cannot be copied at all is refused with the reason.
 * It answers once, to the page that asked, and keeps nothing.
 * Written with String.raw so that its backslashes reach the browser as they are; it must not contain a backtick
 * or a dollar sign followed by a brace.
 */
const PICTURE_SCRIPT = String.raw`
  let picturing = false;
  const MAX_BYTES = ${PICTURE_LIMITS.bytes}, MAX_SIDE = ${PICTURE_LIMITS.side};
  // Stripes with words on them, for something on the page that could not be copied.
  const STRIPES = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="168" height="48"><rect width="168" height="48" fill="#fff1c9"/><path d="M-12 48L36 0M36 48L84 0M84 48L132 0M132 48L180 0" stroke="#f0c050" stroke-width="10"/><text x="84" y="29" font-family="sans-serif" font-size="13" font-weight="700" text-anchor="middle" fill="#5a3a00">not in the picture</text></svg>');
  const NOTHING = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const hostOf = (u) => { try { const at = new URL(u, location.href); return at.origin === location.origin ? 'this project' : at.host || 'another site'; } catch (e) { return 'another site'; } };
  const readAsData = (blob) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(blob); });
  async function picture(want) {
    const gaps = [];
    const gap = (s) => { if (!gaps.includes(s) && gaps.length < 12) gaps.push(s); };
    const root = document.documentElement;
    const W = window.innerWidth, H = window.innerHeight;
    const cw = root.clientWidth || W, ch = root.clientHeight || H;
    const sx = window.scrollX, sy = window.scrollY;
    if (!W || !H) throw new Error('The page has no size to take a picture of.');
    // Every element, in document order: the page's, and then its copy's, which line up one for one.
    const elementsOf = (top) => { const list = [top]; const walk = document.createTreeWalker(top, 1); while (walk.nextNode()) list.push(walk.currentNode); return list; };
    const live = elementsOf(root);
    if (live.length > 20000) throw new Error('The page is too large to copy into a picture: it has ' + live.length + ' elements.');
    let violated = null;
    const onViolation = (e) => { violated = violated || e.effectiveDirective || e.violatedDirective || 'a rule'; };
    document.addEventListener('securitypolicyviolation', onViolation);
    try {
      let budget = 30 * 1024 * 1024;
      const fetched = new Map();
      const asData = (url) => {
        if (/^data:/i.test(url)) return Promise.resolve(url);
        if (!fetched.has(url)) {
          fetched.set(url, (async () => {
            const res = await fetch(url, { mode: 'cors', cache: 'force-cache' });
            if (!res.ok) throw new Error('status ' + res.status);
            const blob = await res.blob();
            budget -= blob.size;
            if (budget < 0) throw new Error('too much');
            return readAsData(blob);
          })());
        }
        return fetched.get(url);
      };
      const URL_IN_CSS = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
      async function inlineCss(text, base) {
        const found = [...new Set([...text.matchAll(URL_IN_CSS)].map((m) => m[2].trim()))].filter((u) => !/^(data:|#|about:)/i.test(u));
        const got = new Map();
        await Promise.all(found.map(async (u) => {
          let abs = u;
          try { abs = new URL(u, base).href; got.set(u, await asData(abs)); } catch (e) { gap('a font or background picture from ' + hostOf(abs) + ' that the page is not allowed to read'); }
        }));
        return text.replace(URL_IN_CSS, (all, q, u) => (got.has(u.trim()) ? 'url("' + got.get(u.trim()) + '")' : all));
      }
      async function sheetText(sheet, depth) {
        if (sheet.disabled) return '';
        let rules = null;
        try { rules = sheet.cssRules; } catch (e) { rules = null; }
        const base = sheet.href || document.baseURI;
        let text = '';
        if (rules) {
          const parts = [];
          for (const rule of rules) {
            if (rule.styleSheet && depth < 4) {
              const inner = await sheetText(rule.styleSheet, depth + 1);
              const m = rule.media && rule.media.mediaText;
              parts.push(m && m !== 'all' ? '@media ' + m + '{' + inner + '}' : inner);
            } else parts.push(rule.cssText);
          }
          text = parts.join('\n');
        } else {
          // A stylesheet from another site can still be read if that site allows it.
          try {
            const res = await fetch(sheet.href, { mode: 'cors', credentials: 'omit' });
            if (!res.ok) throw new Error('status ' + res.status);
            text = await res.text();
          } catch (e) {
            throw new Error('The page is styled by a stylesheet from ' + hostOf(sheet.href) + ' that it is not allowed to read, so a copy of it would not look the same.');
          }
        }
        text = await inlineCss(text, base);
        const m = sheet.media && sheet.media.mediaText;
        return m && m !== 'all' ? '@media ' + m + '{' + text + '}' : text;
      }
      const sheets = [...document.styleSheets, ...(document.adoptedStyleSheets || [])];
      const cssDone = Promise.all(sheets.map((s) => sheetText(s, 0)));

      const copy = root.cloneNode(true);
      const copies = elementsOf(copy);
      if (copies.length !== live.length) throw new Error('The page changed while it was being copied. Try again.');
      const index = new Map(live.map((el, i) => [el, i]));
      const shown = (r) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < W && r.top < H;
      const cover = (c, url, tile) => {
        c.style.setProperty('background-image', 'url("' + url + '")', 'important');
        c.style.setProperty('background-repeat', tile ? 'repeat' : 'no-repeat', 'important');
        c.style.setProperty('background-size', tile ? 'auto' : '100% 100%', 'important');
        c.style.setProperty('background-origin', 'content-box', 'important');
      };
      // Without scripts, as in the copy, a canvas or a frame is laid out as an ordinary box. It is held at the size it has here.
      const keepSize = (el, c) => {
        const r = el.getBoundingClientRect();
        c.style.setProperty('width', (el.offsetWidth === undefined ? r.width : el.offsetWidth) + 'px', 'important');
        c.style.setProperty('height', (el.offsetHeight === undefined ? r.height : el.offsetHeight) + 'px', 'important');
        c.style.setProperty('box-sizing', 'border-box', 'important');
        if (getComputedStyle(el).display === 'inline') c.style.setProperty('display', 'inline-block', 'important');
      };
      const stripe = (el, c) => {
        cover(c, STRIPES, true);
        c.style.setProperty('outline', '2px dashed #b07000', 'important');
        c.style.setProperty('outline-offset', '-2px', 'important');
        keepSize(el, c);
      };
      // A frame, a video or a plugin is not drawn at all in the copy. A plain box of its size and place stands in for it.
      const KEPT = ['display', 'position', 'top', 'left', 'right', 'bottom', 'float', 'margin', 'border', 'border-radius', 'vertical-align', 'z-index', 'transform', 'grid-area', 'flex', 'align-self', 'justify-self', 'order'];
      const standIn = (el, c) => {
        const box = document.createElementNS('http://www.w3.org/1999/xhtml', 'div');
        const cs = getComputedStyle(el);
        for (const name of KEPT) box.style.setProperty(name, cs.getPropertyValue(name));
        if (el.id) box.id = el.id;
        if (el.getAttribute('class')) box.setAttribute('class', el.getAttribute('class'));
        c.replaceWith(box);
        return box;
      };
      // Whether a fixed element is held by something on the page rather than by the window.
      const heldInside = (el) => {
        for (let up = el.parentElement; up && up !== root; up = up.parentElement) {
          const u = getComputedStyle(up);
          if (u.transform !== 'none' || u.filter !== 'none' || u.perspective !== 'none' || /paint|layout|strict|content/.test(u.contain) || (u.backdropFilter && u.backdropFilter !== 'none') || /transform|filter|perspective/.test(u.willChange)) return true;
        }
        return false;
      };
      const tasks = [];
      for (let i = 0; i < live.length; i++) {
        const el = live[i], c = copies[i], tag = el.localName;
        if (tag === 'script' || tag === 'noscript' || tag === 'template' || tag === 'link' || tag === 'style' || tag === 'meta' || (tag === 'source' && el.parentElement && el.parentElement.localName === 'picture')) { c.remove(); continue; }
        if (!(el instanceof HTMLElement || el instanceof SVGElement)) continue;
        const r = el.getBoundingClientRect();
        const seen = shown(r);
        if (el.shadowRoot && seen) gap('the inside of a web component (shadow DOM), which is left empty');
        let onTop = false;
        try { onTop = seen && (el.matches(':modal') || el.matches(':popover-open')); } catch (e) {}
        if (onTop) {
          // Shown above the page, where the page's own layout does not put it. It is drawn where it was, without the dimming behind it.
          gap('the dimming behind a dialog or pop-up shown on top of the page');
          for (const [name, value] of [['position', 'fixed'], ['top', (r.top + sy) + 'px'], ['left', (r.left + sx) + 'px'], ['right', 'auto'], ['bottom', 'auto'], ['margin', '0'], ['width', r.width + 'px'], ['height', r.height + 'px'], ['max-width', 'none'], ['max-height', 'none'], ['box-sizing', 'border-box'], ['z-index', '2147483000'], ['transform', 'none']]) c.style.setProperty(name, value, 'important');
        }
        if (tag === 'input') {
          if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked) c.setAttribute('checked', ''); else c.removeAttribute('checked'); }
          else if (el.type !== 'file') c.setAttribute('value', el.value);
        } else if (tag === 'textarea') c.textContent = el.value;
        else if (tag === 'option') { if (el.selected) c.setAttribute('selected', ''); else c.removeAttribute('selected'); }
        else if (tag === 'img') {
          c.removeAttribute('srcset'); c.removeAttribute('sizes'); c.removeAttribute('loading');
          const src = el.currentSrc || el.src;
          if (src && el.complete && el.naturalWidth) {
            tasks.push((async () => {
              try { c.setAttribute('src', await asData(src)); }
              catch (e) {
                try {
                  const cv = document.createElement('canvas');
                  cv.width = el.naturalWidth; cv.height = el.naturalHeight;
                  cv.getContext('2d').drawImage(el, 0, 0);
                  c.setAttribute('src', cv.toDataURL('image/png'));
                } catch (e2) {
                  c.setAttribute('src', NOTHING);
                  stripe(el, c);
                  if (seen) gap('a picture from ' + hostOf(src) + ' that the page is not allowed to read');
                }
              }
            })());
          }
        } else if (tag === 'canvas') {
          try {
            const data = el.toDataURL('image/png');
            cover(c, data, false);
            keepSize(el, c);
            if (seen && el.width && el.height) {
              const empty = document.createElement('canvas');
              empty.width = el.width; empty.height = el.height;
              if (empty.toDataURL('image/png') === data) gap('a canvas that came out empty; if it shows something on screen (3D drawing often cannot be read back), that is missing');
            }
          } catch (e) {
            stripe(el, c);
            if (seen) gap('a canvas that the page is not allowed to read, because it has drawn something from another site');
          }
        } else if (tag === 'video') {
          const v = standIn(el, c);
          try {
            if (el.readyState < 2) throw new Error('no frame');
            const cv = document.createElement('canvas');
            cv.width = el.videoWidth; cv.height = el.videoHeight;
            cv.getContext('2d').drawImage(el, 0, 0);
            cover(v, cv.toDataURL('image/png'), false);
            keepSize(el, v);
          } catch (e) {
            stripe(el, v);
            if (seen) gap('a video, which could not be read');
          }
        } else if (tag === 'iframe' || tag === 'frame' || tag === 'embed' || tag === 'object') {
          stripe(el, standIn(el, c));
          if (seen) gap('a frame inside the page' + (el.src || el.data ? ' (' + hostOf(el.src || el.data) + ')' : ''));
        } else if (tag === 'image' && el instanceof SVGElement) {
          const href = el.href && el.href.baseVal;
          if (href) tasks.push(asData(new URL(href, document.baseURI).href).then((d) => { c.setAttribute('href', d); c.removeAttributeNS('http://www.w3.org/1999/xlink', 'href'); }, () => { if (seen) gap('a picture inside an SVG drawing, from ' + hostOf(href)); }));
        }
        const inline = c.getAttribute && c.getAttribute('style');
        if (inline && /url\(/i.test(inline)) tasks.push(inlineCss(inline, document.baseURI).then((t) => c.setAttribute('style', t)));
        const cs = getComputedStyle(el);
        if (cs.position === 'fixed' && !onTop && !heldInside(el)) {
          // In the copy the page does not scroll, so what stays put on the screen is put where the screen was.
          c.style.setProperty('top', (parseFloat(cs.top) + sy) + 'px', 'important');
          c.style.setProperty('left', (parseFloat(cs.left) + sx) + 'px', 'important');
          c.style.setProperty('bottom', 'auto', 'important');
          c.style.setProperty('right', 'auto', 'important');
          c.style.setProperty('width', cs.width, 'important');
          c.style.setProperty('height', cs.height, 'important');
        } else if (cs.position === 'sticky' && seen && (sy || sx)) gap('a part that stays in place as the page scrolls, which is drawn where it sits in the page');
        if (el !== root && el !== document.body && (el.scrollTop || el.scrollLeft) && seen) {
          // A box scrolled on its own: its contents are moved by as much as it was scrolled.
          for (const child of c.children) child.style && child.style.setProperty('translate', (-el.scrollLeft) + 'px ' + (-el.scrollTop) + 'px', 'important');
          if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) gap('text in a box scrolled on its own, which is drawn from the top of the box');
        }
      }
      // Something part way through an animation is drawn as it is now, and held there.
      if (document.getAnimations) {
        for (const a of document.getAnimations()) {
          const fx = a.effect;
          if (!fx || !fx.target || fx.pseudoElement || !index.has(fx.target) || !fx.getKeyframes) continue;
          const c = copies[index.get(fx.target)], cs = getComputedStyle(fx.target);
          for (const frame of fx.getKeyframes()) {
            for (const p of Object.keys(frame)) {
              if (p === 'offset' || p === 'computedOffset' || p === 'easing' || p === 'composite') continue;
              const name = p === 'cssFloat' ? 'float' : p.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
              c.style.setProperty(name, cs.getPropertyValue(name), 'important');
            }
          }
          c.style.setProperty('animation', 'none', 'important');
          c.style.setProperty('transition', 'none', 'important');
        }
      }
      // The copy does not scroll: it is moved by as much as the page was scrolled.
      copy.style.setProperty('translate', (-sx) + 'px ' + (-sy) + 'px', 'important');
      const css = (await cssDone).join('\n');
      await Promise.all(tasks);
      const head = copy.querySelector('head') || copy;
      const style = document.createElementNS('http://www.w3.org/1999/xhtml', 'style');
      style.textContent = css;
      head.append(style);
      const xml = new XMLSerializer().serializeToString(copy);
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '"><foreignObject x="0" y="0" width="' + cw + '" height="' + ch + '">' + xml + '</foreignObject></svg>';
      const img = new Image();
      await new Promise((ok, no) => {
        img.onload = ok;
        img.onerror = () => no(new Error(violated ? 'The project\'s own rules for its page (its content security policy, ' + violated + ') do not allow the copy to be drawn.' : 'The browser could not draw the copy of the page.'));
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      });
      // Fonts in the copy are read as it is drawn. Give them a moment.
      await new Promise((ok) => setTimeout(ok, 150));
      // The colour behind the page, as the browser paints it past the end of the page.
      const ground = (el) => { const b = el && getComputedStyle(el).backgroundColor; return b && b !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(b) ? b : null; };
      const back = ground(root) || ground(document.body) || '#ffffff';
      let scale = Math.min(Math.max(1, want || 1), 2, MAX_SIDE / W, MAX_SIDE / H);
      for (let tries = 0; tries < 4; tries++) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(W * scale));
        canvas.height = Math.max(1, Math.round(H * scale));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = back;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        let blob;
        try { blob = await new Promise((ok) => canvas.toBlob(ok, 'image/png')); } catch (e) { throw new Error('This browser does not let a page copy itself into a picture.'); }
        if (!blob) throw new Error('The browser could not make the picture.');
        if (blob.size <= MAX_BYTES) return { png: await blob.arrayBuffer(), view: [W, H], scale, gaps };
        scale = scale > 1 ? 1 : scale * 0.7;
      }
      throw new Error('The picture came out larger than ' + Math.round(MAX_BYTES / 1024 / 1024) + ' MB.');
    } finally {
      document.removeEventListener('securitypolicyviolation', onViolation);
    }
  }
  // Answers one ask, from the app's own page, with one picture or the reason there is none, to that page only.
  function answerPicture(to, ask, want) {
    if (typeof ask !== 'string' || !/^[0-9a-f]{16,64}$/.test(ask)) return;
    const page = location.pathname + location.search;
    const answer = (more, moved) => window.parent.postMessage(Object.assign({ coopModePoint: 'picture', ask: ask, page: page }, more), to, moved || []);
    if (picturing) return answer({ error: 'A picture is already being taken.' });
    picturing = true;
    window.parent.postMessage({ coopModePoint: 'picture-taking', ask: ask }, to);
    stop();
    picture(typeof want === 'number' ? want : 1).then(
      (got) => answer({ png: got.png, view: got.view, scale: got.scale, gaps: got.gaps }, [got.png]),
      (err) => answer({ error: String((err && err.message) || err).slice(0, 300) }),
    ).finally(() => { picturing = false; });
  }
`;

/**
 * The script the door adds to the project's pages. It is written out as text here because it runs in the
 * project's page, not in the app. It takes orders only from the page that frames it, and it only ever
 * reports; it changes nothing in the project's page but an outline of its own while pointing is on.
 */
export const pointScript = (allowed: string[]): string => `(() => {
  if (window.__coopModePoint || window.parent === window) return;
  window.__coopModePoint = true;
  // The only pages this script answers to, and the only ones it tells anything: the app's own, on this computer.
  const allowed = ${JSON.stringify(allowed)};
  const tell = (what, more) => { for (const to of allowed) window.parent.postMessage(Object.assign({ coopModePoint: what }, more || {}), to); };
  let on = false, box = null, tag = null;
  const cut = (s, n) => (s.length > n ? s.slice(0, n) : s);
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, '\\\\$&'));
  // A short way to find the element again: its id if it has one, or its place under the nearest thing that does.
  function step(el) {
    const name = el.tagName.toLowerCase();
    if (el.id) return name + '#' + esc(el.id);
    const classes = [...el.classList].filter((c) => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c)).slice(0, 2).map((c) => '.' + c).join('');
    const same = el.parentElement ? [...el.parentElement.children].filter((c) => c.tagName === el.tagName) : [];
    // Its place among the others is only said when its classes do not already tell it apart from them.
    const alike = classes ? same.filter((c) => c.matches(name + classes)) : same;
    return name + classes + (alike.length > 1 ? ':nth-of-type(' + (same.indexOf(el) + 1) + ')' : '');
  }
  function selector(el) {
    const steps = [];
    for (let at = el; at && at.nodeType === 1 && steps.length < 6; at = at.parentElement) {
      steps.unshift(step(at));
      if (at.id || at === document.body) break;
    }
    return steps.join(' > ');
  }
  function describe(el, x, y) {
    const r = el.getBoundingClientRect();
    const shell = el.cloneNode(false).outerHTML;
    const open = shell.replace(/<\\/[^>]+>$/, '');
    const found = {
      page: location.pathname + location.search,
      selector: selector(el),
      tag: el.tagName.toLowerCase(),
      text: cut((el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('alt') || el.value || '').replace(/\\s+/g, ' ').trim(), 300),
      html: cut(el.children.length ? open + ' …' : cut(el.outerHTML, 800), 800),
      box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      at: [Math.round(x), Math.round(y)],
      view: [window.innerWidth, window.innerHeight],
    };
    if (el.tagName === 'CANVAS' && r.width && r.height) {
      found.canvas = { at: [Math.round(((x - r.left) / r.width) * el.width), Math.round(((y - r.top) / r.height) * el.height)], size: [el.width, el.height] };
    }
    return found;
  }
  function under(x, y) {
    if (box) box.style.display = 'none';
    if (tag) tag.style.display = 'none';
    const el = document.elementFromPoint(x, y);
    if (box) box.style.display = '';
    if (tag) tag.style.display = '';
    return el && el !== document.documentElement ? el : document.body;
  }
  function outline(el) {
    if (!box || !el) return;
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    tag.textContent = step(el) + '  ' + Math.round(r.width) + ' × ' + Math.round(r.height);
    const below = r.bottom + 26 < window.innerHeight;
    Object.assign(tag.style, { left: Math.max(4, Math.min(r.left, window.innerWidth - 240)) + 'px', top: (below ? r.bottom + 4 : Math.max(4, r.top - 24)) + 'px' });
  }
  const move = (e) => outline(under(e.clientX, e.clientY));
  const block = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
  function pick(e) {
    block(e);
    const el = under(e.clientX, e.clientY);
    const found = describe(el, e.clientX, e.clientY);
    stop();
    tell('picked', { pointed: found });
  }
  const key = (e) => { if (e.key === 'Escape') { block(e); stop(); tell('cancelled'); } };
  const swallow = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'contextmenu', 'dblclick'];
  function start() {
    if (on) return;
    on = true;
    box = document.createElement('div');
    tag = document.createElement('div');
    Object.assign(box.style, { position: 'fixed', zIndex: 2147483646, pointerEvents: 'none', border: '2px solid #f2b705', background: 'rgba(242,183,5,0.14)', boxSizing: 'border-box', left: '-10px', top: '-10px', width: '0', height: '0' });
    Object.assign(tag.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none', padding: '2px 6px', background: '#18231e', color: '#fff', font: '12px/1.4 ui-monospace, Menlo, Consolas, monospace', borderRadius: '2px', whiteSpace: 'nowrap', maxWidth: '236px', overflow: 'hidden', textOverflow: 'ellipsis', left: '-400px', top: '0' });
    document.documentElement.append(box, tag);
    document.documentElement.style.setProperty('cursor', 'crosshair', 'important');
    addEventListener('mousemove', move, true);
    addEventListener('click', pick, true);
    addEventListener('keydown', key, true);
    for (const name of swallow) addEventListener(name, block, true);
  }
  function stop() {
    if (!on) return;
    on = false;
    removeEventListener('mousemove', move, true);
    removeEventListener('click', pick, true);
    removeEventListener('keydown', key, true);
    for (const name of swallow) removeEventListener(name, block, true);
    document.documentElement.style.removeProperty('cursor');
    if (box) box.remove();
    if (tag) tag.remove();
    box = tag = null;
  }
${PICTURE_SCRIPT}
  addEventListener('message', (e) => {
    if (e.source !== window.parent || !allowed.includes(e.origin) || !e.data || typeof e.data !== 'object') return;
    if (e.data.coopModePoint === 'start') start();
    if (e.data.coopModePoint === 'stop') stop();
    if (e.data.coopModePoint === 'hello') tell('ready');
    if (e.data.coopModePoint === 'picture') answerPicture(e.origin, e.data.ask, e.data.scale);
  });
  tell('ready');
})();
`;

const TAG = `<script src="${POINT_PATH}"></script>`;

/** Adds the script to a page of HTML: in the head where there is one, so it is there before the page's own scripts ask for anything. */
export function withPointer(html: string): string {
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + TAG + html.slice(head.index + head[0].length);
  const start = /<html[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  return start ? html.slice(0, start.index + start[0].length) + TAG + html.slice(start.index + start[0].length) : TAG + html;
}

export interface PreviewFront {
  /** Puts the door in front of the project at `upstream`, and gives the address to show the preview at on this computer. */
  show(upstream: string): Promise<string>;
  /** What a page on another device has to show to be let in. Null when the door answers this computer only. */
  readonly key: string | null;
  close(): void;
}

export interface FrontOptions {
  /** Where the app's own page is served from. The script in the project's page talks to pages from there and to no others. */
  allowed: () => string[];
  /** The addresses other devices on the network reach this computer at. With any, the door answers there too, to whoever holds the key. */
  network?: string[];
}

/** The path and query of a request, without the key. */
function withoutKey(url: string): string {
  const at = new URL(url, 'http://door');
  at.searchParams.delete(KEY_PARAM);
  return at.pathname + at.search;
}

export function createPreviewFront(opts: FrontOptions): PreviewFront {
  const network = opts.network ?? [];
  const key = network.length ? randomBytes(16).toString('hex') : null;
  let server: Server | null = null;
  let listening: Promise<number> | null = null;
  let target: { host: string; port: number } | null = null;

  const same = (given: string | null | undefined): boolean => {
    if (!key || typeof given !== 'string') return false;
    const [mine, theirs] = [Buffer.from(key), Buffer.from(given)];
    return mine.length === theirs.length && timingSafeEqual(mine, theirs);
  };
  const cookies = (req: IncomingMessage): string[] => String(req.headers.cookie ?? '').split(';').map((c) => c.trim()).filter(Boolean);
  const cookieKey = (req: IncomingMessage): string | null => cookies(req).find((c) => c.startsWith(`${KEY_COOKIE}=`))?.slice(KEY_COOKIE.length + 1) ?? null;

  /**
   * Who is calling. "here" is this computer, called by its own name. "there" is another device on the
   * network, calling one of the addresses the app said it can be reached at; it still has to show the key.
   * Anything else is refused: a name from elsewhere pointed here, or this computer's own name used from outside.
   */
  function caller(req: IncomingMessage, port: number): 'here' | 'there' | null {
    const from = req.socket.remoteAddress ?? '';
    const local = from === '127.0.0.1' || from === '::1' || from === '::ffff:127.0.0.1';
    const host = String(req.headers.host ?? '');
    if (['127.0.0.1', 'localhost'].some((name) => host === `${name}:${port}`)) return local ? 'here' : null;
    return key && network.some((address) => host === `${address}:${port}`) ? 'there' : null;
  }

  /** What is passed on to the project: everything the browser sent, less the key. */
  function forwarded(req: IncomingMessage): IncomingMessage['headers'] {
    // Asked for as it is, not compressed, so that a page of HTML can be read and added to.
    const headers: IncomingMessage['headers'] = { ...req.headers, 'accept-encoding': 'identity' };
    const kept = cookies(req).filter((c) => !isKeyCookie(c));
    if (kept.length) headers.cookie = kept.join('; ');
    else delete headers.cookie;
    return headers;
  }

  function pass(req: IncomingMessage, res: ServerResponse, port: number): void {
    const who = caller(req, port);
    if (!who || !target) return void res.writeHead(404).end();
    if (who === 'there') {
      // The first request from another device shows the key in its address. It is traded for a cookie the
      // project's scripts cannot read, and the address is asked for again without it. An address that still
      // has the key in it, as the frame's does each time it is loaded, is sent round the same way, so the
      // project is never asked for an address with the key in it.
      const shown = new URL(req.url ?? '/', 'http://door').searchParams.get(KEY_PARAM);
      const known = same(cookieKey(req));
      if (shown !== null) {
        if (req.method !== 'GET' || !(same(shown) || known)) return void res.writeHead(404).end();
        return void res.writeHead(302, { location: withoutKey(req.url ?? '/'), 'set-cookie': `${KEY_COOKIE}=${key}; Path=/; HttpOnly; SameSite=Lax`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end();
      }
      if (!known) return void res.writeHead(404).end();
    }
    if (req.method === 'GET' && req.url?.split('?')[0] === POINT_PATH) {
      return void res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(pointScript(opts.allowed()));
    }
    const headers = forwarded(req);
    const out = request({ host: target.host, port: target.port, method: req.method, path: req.url, headers }, (back) => {
      const type = String(back.headers['content-type'] ?? '');
      const plain = !back.headers['content-encoding'] || back.headers['content-encoding'] === 'identity';
      if (req.method !== 'GET' || !/^text\/html\b/i.test(type) || !plain || back.statusCode !== 200) {
        res.writeHead(back.statusCode ?? 502, back.headers);
        return void back.pipe(res);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let given = false;
      back.on('data', (chunk: Buffer) => {
        if (given) return void res.write(chunk);
        chunks.push(chunk);
        size += chunk.length;
        if (size > INJECT_LIMIT) {
          // Too large to hold. It goes on as it came.
          given = true;
          res.writeHead(200, back.headers);
          for (const held of chunks) res.write(held);
        }
      });
      back.on('end', () => {
        if (given) return void res.end();
        const page = Buffer.from(withPointer(Buffer.concat(chunks).toString('utf8')), 'utf8');
        const { 'content-length': _length, 'transfer-encoding': _chunked, ...rest } = back.headers;
        res.writeHead(200, { ...rest, 'content-length': String(page.length) });
        res.end(page);
      });
      back.on('error', () => res.destroy());
    });
    out.on('error', () => {
      if (res.headersSent) return void res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('The project is not answering. It may be starting again.');
    });
    req.pipe(out);
  }

  /** A connection the project keeps open, as a development server does to reload the page. It is joined to the project as it is. */
  function join(req: IncomingMessage, socket: Duplex, head: Buffer, port: number): void {
    const who = caller(req, port);
    if (!who || !target || (who === 'there' && !same(cookieKey(req)))) return void socket.destroy();
    const kept = cookies(req).filter((c) => !isKeyCookie(c));
    const up = connect(target.port, target.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        // The key stays out of what the project is sent here too.
        if (req.rawHeaders[i]!.toLowerCase() === 'cookie') continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      if (kept.length) lines.push(`Cookie: ${kept.join('; ')}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  }

  return {
    show(upstream) {
      const to = new URL(upstream);
      target = { host: to.hostname, port: Number(to.port) };
      listening ??= new Promise<number>((resolve, reject) => {
        const made = createServer((req, res) => pass(req, res, (made.address() as AddressInfo).port));
        made.on('upgrade', (req, socket, head) => join(req, socket, head, (made.address() as AddressInfo).port));
        made.once('error', reject);
        made.listen(0, network.length ? '0.0.0.0' : '127.0.0.1', () => {
          server = made;
          resolve((made.address() as AddressInfo).port);
        });
      });
      return listening.then((port) => `http://127.0.0.1:${port}/`);
    },
    key,
    close() {
      target = null;
      listening = null;
      server?.closeAllConnections?.();
      server?.close();
      server = null;
    },
  };
}
