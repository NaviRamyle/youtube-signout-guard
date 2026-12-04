/*
 * Sign-out Guard - content script.
 * Asks for confirmation before a "Sign out" item in YouTube's account menu
 * (and Google's account switcher) does anything.
 * No network requests, no data collection. Runs at document_start so its
 * capture-phase listeners on window run before any listener the page adds.
 */
(() => {
  'use strict';

  if (globalThis.__signoutGuard) return; // one copy per frame
  globalThis.__signoutGuard = true;

  const HOST_TAG = 'signout-guard-root';
  const LABEL_RE = /^(sign out|sign out of all accounts|log out|logout)$/i;
  const ARM_MS = 500;   // pointer clicks on "Sign out"/backdrop ignored this soon after opening
  const CAPTURE = { capture: true };
  const CAPTURE_ACTIVE = { capture: true, passive: false };

  let enabled = true;  // default on until storage answers
  let bypass = false;  // set while we replay the real sign-out click
  let active = null;   // the open dialog, if any
  let touchStart = null;

  // ---------------------------------------------------------------- settings
  try {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.get({ enabled: true }, (v) => {
        if (!chrome.runtime.lastError && v) enabled = v.enabled !== false;
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'sync' && changes.enabled) enabled = changes.enabled.newValue !== false;
      });
    }
  } catch (_) { /* not running as an extension (tests) or context gone */ }

  // --------------------------------------------------------------- detection
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function isLogoutUrl(raw) {
    let u;
    try { u = new URL(raw, document.baseURI); } catch (_) { return false; }
    const path = u.pathname.replace(/\/+$/, '').toLowerCase();
    const host = u.hostname.toLowerCase();
    const sameHost = u.protocol === location.protocol && u.host === location.host;
    const youtube = host === 'youtube.com' || host.endsWith('.youtube.com');
    const google = host === 'google.com' || host.endsWith('.google.com');
    if (path === '/logout') return sameHost || youtube || google;
    if (path === '/accounts/logout') return sameHost || google;
    return false;
  }

  function hrefOf(el) {
    const name = el.localName;
    if (name !== 'a' && name !== 'area') return null;
    const raw = el.getAttribute('href') || el.getAttribute('xlink:href');
    return raw ? raw.trim() : null;
  }

  function parentOf(node) {
    return node.parentNode && node.parentNode.nodeType === 11 ? node.parentNode.host : node.parentNode;
  }

  function isEditable(el) {
    return el.isContentEditable || /^(input|textarea|select)$/.test(el.localName);
  }

  // Is the element inside something menu-like? Used only by the text fallback.
  function inMenu(el) {
    for (let n = el, i = 0; n && n.nodeType === 1 && i < 25; n = parentOf(n), i++) {
      const role = n.getAttribute('role');
      if (role && /^(menu|menuitem|menuitemradio|listbox|option|dialog)$/.test(role)) return true;
      if (/menu|popup|dropdown|account/.test(n.localName)) return true;
    }
    return false;
  }

  // Walks the event path from the target up. Returns { el, url, label } or null.
  function findSignOut(path) {
    let sawOtherLink = false;
    const max = Math.min(path.length, 16);
    for (let i = 0; i < max; i++) {
      const n = path[i];
      if (!n || n.nodeType !== 1) continue;
      if (n === document.body || n === document.documentElement) break;
      if (isEditable(n)) return null;
      const href = hrefOf(n);
      if (!href) continue;
      if (isLogoutUrl(href)) return { el: n, url: new URL(href, document.baseURI).href, label: norm(n.textContent).slice(0, 80) };
      if (!/^(#|javascript:)/i.test(href)) sawOtherLink = true;
    }
    if (sawOtherLink) return null;
    // Fallback: an exact "Sign out" label inside a menu (English only).
    for (let i = 0; i < Math.min(path.length, 8); i++) {
      const n = path[i];
      if (!n || n.nodeType !== 1) continue;
      if (n === document.body || n === document.documentElement) break;
      const text = norm(n.textContent);
      if (text.length <= 40 && LABEL_RE.test(text) && inMenu(n)) return { el: n, url: null, label: text };
    }
    return null;
  }

  // ------------------------------------------------------------------ dialog
  function deepActiveElement() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function copyFor(match) {
    const h = location.hostname;
    const again = 'You’ll need to sign in again to use your account here.';
    if (h === 'music.youtube.com') return { title: 'Sign out of YouTube Music?', body: again };
    if (h === 'studio.youtube.com') return { title: 'Sign out of YouTube Studio?', body: again };
    if (h === 'youtube.com' || h.endsWith('.youtube.com')) return { title: 'Sign out of YouTube?', body: again };
    if (/all accounts/i.test(match.label || '')) {
      return { title: 'Sign out of all accounts?', body: 'You’ll be signed out of every Google Account in this browser.' };
    }
    return { title: 'Sign out?', body: again };
  }

  function parseRgb(c) {
    const m = /^rgba?\(([^)]+)\)$/.exec(c || '');
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (p.length < 3 || (p.length > 3 && p[3] === 0)) return null; // transparent
    return p;
  }

  function isDark() {
    if (location.hostname === 'music.youtube.com') return true;  // always dark
    const html = document.documentElement;
    const app = document.querySelector('ytd-app, ytcp-app, ytm-app');
    for (const el of [html, document.body, app]) {               // YouTube / Studio dark theme
      if (el && el.hasAttribute('dark') && el.getAttribute('dark') !== 'false') return true;
    }
    for (const el of [document.body, html, app]) {               // else the page's own background
      if (!el) continue;
      const rgb = parseRgb(getComputedStyle(el).backgroundColor);
      if (rgb) return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 < 0.45;
    }
    return !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  }

  const CSS = `
:host { all: initial !important; position: fixed !important; inset: 0 !important;
  z-index: 2147483647 !important; display: block !important; }
.sg { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
  font-family: Roboto, "YouTube Sans", Arial, Helvetica, sans-serif; -webkit-font-smoothing: antialiased; }
.backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, .6); animation: sg-fade .12s ease-out; }
.light .backdrop { background: rgba(0, 0, 0, .4); }
.dialog { --sg-ready: 1; position: relative; box-sizing: border-box; width: min(400px, calc(100vw - 32px));
  max-height: calc(100vh - 32px); overflow: auto; padding: 24px; border-radius: 12px; text-align: left;
  background: #212121; color: #f1f1f1; box-shadow: 0 4px 32px rgba(0, 0, 0, .5); animation: sg-pop .14s ease-out; }
.light .dialog { background: #fff; color: #0f0f0f; box-shadow: 0 4px 32px rgba(0, 0, 0, .25); }
h2 { margin: 0 0 8px; font-size: 20px; line-height: 28px; font-weight: 500; letter-spacing: 0; color: inherit; }
p { margin: 0; font-size: 14px; line-height: 20px; color: #aaa; }
.light p { color: #606060; }
.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 24px; }
button { appearance: none; border: 0; margin: 0; height: 36px; padding: 0 16px; border-radius: 18px;
  font: 500 14px/36px Roboto, Arial, Helvetica, sans-serif; cursor: pointer; white-space: nowrap; outline: none; }
.tonal { background: rgba(255, 255, 255, .1); color: #f1f1f1; }
.tonal:hover { background: rgba(255, 255, 255, .2); }
.filled { background: #f1f1f1; color: #0f0f0f; }
.filled:hover { background: #d9d9d9; }
.light .tonal { background: rgba(0, 0, 0, .05); color: #0f0f0f; }
.light .tonal:hover { background: rgba(0, 0, 0, .1); }
.light .filled { background: #0f0f0f; color: #fff; }
.light .filled:hover { background: #272727; }
button:focus-visible { box-shadow: 0 0 0 2px #212121, 0 0 0 4px #3ea6ff; }
.light button:focus-visible { box-shadow: 0 0 0 2px #fff, 0 0 0 4px #065fd4; }
@keyframes sg-fade { from { opacity: 0; } }
@keyframes sg-pop { from { opacity: 0; transform: scale(.96); } }
@media (prefers-reduced-motion: reduce) { .backdrop, .dialog { animation: none; } }
`;

  function make(tag, attrs, text) {
    const el = document.createElement(tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    if (text) el.textContent = text;
    return el;
  }

  function openGuard(match, ev) {
    const path = ev.composedPath();
    const mouse = ev.type === 'click' || ev.type === 'auxclick';
    // How to replay it: a mouse click keeps its spot; a key press or tap replays
    // like el.click() (detail 0), which is what YouTube's own items do for Enter.
    const init = {
      detail: mouse ? ev.detail : 0,
      ctrlKey: !!ev.ctrlKey, metaKey: !!ev.metaKey, shiftKey: !!ev.shiftKey, altKey: !!ev.altKey,
    };
    if (mouse) Object.assign(init, { clientX: ev.clientX, clientY: ev.clientY, screenX: ev.screenX, screenY: ev.screenY });
    const ctx = {
      target: path.find((n) => n && n.nodeType === 1) || match.el,
      el: match.el,
      url: match.url,
      newTab: ev.type === 'auxclick',
      returnFocus: deepActiveElement(),
      copy: copyFor(match),
      init,
    };
    try {
      showDialog(ctx);
    } catch (_) {
      active = null;
      let ok = false;
      try { ok = window.confirm(ctx.copy.title + '\n\n' + ctx.copy.body); } catch (_) { ok = false; }
      if (ok) proceed(ctx);
    }
  }

  function showDialog(ctx) {
    const parent = document.documentElement;
    if (!parent || typeof parent.attachShadow !== 'function') throw new Error('no shadow DOM');
    const host = document.createElement(HOST_TAG);
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    const wrap = make('div', { class: 'sg ' + (isDark() ? 'dark' : 'light') });
    const backdrop = make('div', { class: 'backdrop', 'data-action': 'cancel' });
    const dialog = make('div', {
      class: 'dialog', role: 'alertdialog', 'aria-modal': 'true',
      'aria-labelledby': 'sg-title', 'aria-describedby': 'sg-desc',
    });
    const title = make('h2', { id: 'sg-title' }, ctx.copy.title);
    const desc = make('p', { id: 'sg-desc' }, ctx.copy.body);
    const actions = make('div', { class: 'actions' });
    const cancelBtn = make('button', { type: 'button', class: 'tonal', 'data-action': 'cancel' }, 'Cancel');
    const confirmBtn = make('button', { type: 'button', class: 'filled', 'data-action': 'confirm' }, 'Sign out');
    actions.append(cancelBtn, confirmBtn);
    dialog.append(title, desc, actions);
    wrap.append(backdrop, dialog);
    root.append(style, wrap);
    parent.appendChild(host);
    if (getComputedStyle(dialog).getPropertyValue('--sg-ready').trim() !== '1') {
      host.remove();
      throw new Error('dialog styles did not apply');
    }
    active = {
      host, ctx, buttons: [cancelBtn, confirmBtn],
      pressed: null,       // the control a pointer went down on
      keyDown: false,      // a key went down inside the dialog since it opened
      refocus: 0,
      openedAt: performance.now(),
    };
    cancelBtn.focus({ preventScroll: true });
  }

  function closeDialog() {
    if (!active) return null;
    const { host, ctx } = active;
    active = null;
    host.remove();
    return ctx;
  }

  function cancel() {
    const ctx = closeDialog();
    const f = ctx && ctx.returnFocus;
    if (f && f.isConnected && typeof f.focus === 'function') {
      try { f.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
  }

  // Replays the original activation so the site's own sign-out code runs.
  function proceed(ctx) {
    bypass = true;
    try {
      // A middle-click meant "open in a new tab": do that with the link itself.
      if (ctx.newTab && ctx.url) {
        window.open(ctx.url, '_blank', 'noopener');
        return;
      }
      const el = [ctx.target, ctx.el].find((n) => n && n.isConnected);
      if (el) {
        el.dispatchEvent(new MouseEvent('click', Object.assign({
          bubbles: true, cancelable: true, composed: true, view: window, button: 0,
        }, ctx.init)));
      } else if (ctx.url) {
        location.assign(ctx.url);
      }
    } finally {
      bypass = false;
    }
  }

  function confirmAndGo() {
    const ctx = closeDialog();
    if (ctx) proceed(ctx);
  }

  // ------------------------------------------------------------ event wiring
  const inHost = (e) => !!active && e.composedPath().includes(active.host);

  function actionOf(e) {
    for (const n of e.composedPath()) {
      if (n === active.host) break;
      if (n.nodeType === 1 && n.hasAttribute('data-action')) return { name: n.getAttribute('data-action'), el: n };
    }
    return null;
  }

  // While the dialog is open the page sees no input at all.
  function shield(e) {
    if (!inHost(e)) {
      if (e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); }
      return;
    }
    e.stopImmediatePropagation();
    if (e.type === 'pointerdown' || e.type === 'mousedown') {
      const a = actionOf(e);
      active.pressed = a ? a.el : null;
    } else if (e.type === 'click') {
      const a = actionOf(e);
      if (!a) return;
      // A mouse/touch click only counts if it also started on that control, and a
      // fast second click (double-click on the menu item) can't confirm or dismiss.
      if (e.detail > 0) {
        if (active.pressed !== a.el) return;
        if (a.el !== active.buttons[0] && performance.now() - active.openedAt < ARM_MS) return;
      }
      if (a.name === 'confirm') confirmAndGo();
      else cancel();
    }
  }

  function onKeyWhileOpen(e) {
    const inside = inHost(e);
    if (e.type === 'keydown' && inside) active.keyDown = true;
    if (e.type === 'keydown') {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        cancel();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const b = active.buttons;
        const i = b.indexOf(active.host.shadowRoot.activeElement);
        b[(i + (e.shiftKey ? -1 : 1) + b.length) % b.length].focus();
      } else if (!inside || e.repeat) {
        e.preventDefault();
      }
    } else if (!inside || !active.keyDown) {
      // keyup/keypress from the key that opened the dialog: it must not press Cancel.
      e.preventDefault();
    }
    e.stopImmediatePropagation();
  }

  function onActivate(e) {
    if (active) return shield(e);
    if (bypass || !enabled) return;
    if (e.type === 'click' && e.button !== 0) return;
    if (e.type === 'auxclick' && e.button !== 1) return;
    const m = findSignOut(e.composedPath());
    if (!m) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openGuard(m, e);
  }

  function onKeyDown(e) {
    if (active) return onKeyWhileOpen(e);
    if (bypass || !enabled || e.repeat || e.isComposing) return;
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    const m = findSignOut(e.composedPath());
    if (!m) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openGuard(m, e);
  }

  function onTouchStart(e) {
    if (active) return shield(e);
    const t = e.touches.length === 1 ? e.touches[0] : null;
    touchStart = t ? { x: t.clientX, y: t.clientY } : null;
  }

  function onTouchEnd(e) {
    if (active) return shield(e);
    if (bypass || !enabled || !touchStart || e.changedTouches.length !== 1) return;
    const t = e.changedTouches[0];
    if (Math.abs(t.clientX - touchStart.x) > 10 || Math.abs(t.clientY - touchStart.y) > 10) return;
    const m = findSignOut(e.composedPath());
    if (!m) return;
    const path = e.composedPath();
    if (e.cancelable) e.preventDefault(); // no mouse events or click follow
    e.stopImmediatePropagation();
    openGuard(m, { composedPath: () => path, clientX: t.clientX, clientY: t.clientY, screenX: t.screenX, screenY: t.screenY });
  }

  function onFocusIn(e) {
    if (!active) return;
    if (inHost(e)) { e.stopImmediatePropagation(); return; }
    // Something moved focus back into the page: pull it into the dialog (a few times at most).
    if (active.refocus++ < 3) setTimeout(() => { if (active) active.buttons[0].focus({ preventScroll: true }); }, 0);
  }

  function onPassThroughWhileOpen(e) {
    if (active) shield(e);
  }

  window.addEventListener('click', onActivate, CAPTURE_ACTIVE);
  window.addEventListener('auxclick', onActivate, CAPTURE_ACTIVE);
  window.addEventListener('keydown', onKeyDown, CAPTURE_ACTIVE);
  window.addEventListener('keyup', (e) => { if (active) onKeyWhileOpen(e); }, CAPTURE_ACTIVE);
  window.addEventListener('keypress', (e) => { if (active) onKeyWhileOpen(e); }, CAPTURE_ACTIVE);
  window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  window.addEventListener('touchend', onTouchEnd, CAPTURE_ACTIVE);
  window.addEventListener('focusin', onFocusIn, CAPTURE);
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'contextmenu']) {
    window.addEventListener(type, onPassThroughWhileOpen, CAPTURE_ACTIVE);
  }
})();
