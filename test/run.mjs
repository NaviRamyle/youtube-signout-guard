#!/usr/bin/env node
/*
 * Sign-out Guard tests.
 *
 * Starts a throwaway headless Chrome (fresh temp profile, never your own) and a local
 * HTTPS server that serves copies of the YouTube, YouTube Studio and Google account
 * switcher menus as www.youtube.com, studio.youtube.com, ogs.google.com and so on.
 * Chrome's host resolver maps only those names to the local server and every other
 * name to nowhere, so no request leaves the machine and no real site is opened.
 *
 *   node test/run.mjs                 load the real extension (Load unpacked over CDP)
 *   node test/run.mjs --inject        inject content.js instead (any Chromium, e.g. chrome-headless-shell)
 *   node test/run.mjs --screenshots   also write docs/screenshot-*.png
 *   CHROME_PATH=/path/to/chrome       pick the browser
 *
 * Needs Node 18+ and openssl (for a throwaway self-signed certificate).
 */
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(ROOT, 'extension');
const FIX = join(ROOT, 'test', 'fixtures');
const DOCS = join(ROOT, 'docs');
const argv = new Set(process.argv.slice(2));
let mode = argv.has('--inject') ? 'inject' : 'extension';
const SHOTS = argv.has('--screenshots');
const KEEP = argv.has('--keep');
const ARM_MS = 500; // must match content.js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ browser
function findChrome() {
  const env = process.env.CHROME_PATH;
  if (env) return env;
  const c = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const hit = c.find((p) => existsSync(p));
  if (!hit) throw new Error('No Chrome found. Set CHROME_PATH.');
  return hit;
}

const HOSTS = ['www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'studio.youtube.com',
  'ogs.google.com', 'www.google.com', 'accounts.google.com', 'myaccount.google.com', 'example.com'];

class CDP {
  constructor(proc) {
    this.out = proc.stdio[3];
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    const dec = new StringDecoder('utf8');
    let buf = '';
    proc.stdio[4].on('data', (chunk) => {
      buf += dec.write(chunk);
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        this.dispatch(msg);
      }
    });
  }
  dispatch(m) {
    if (m.id && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(p.method + ': ' + m.error.message));
      else p.resolve(m.result);
      return;
    }
    for (const l of [...this.listeners]) l(m);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ': timed out')); }, 20000);
      this.pending.set(id, { resolve, reject, method, timer });
      this.out.write(JSON.stringify(msg) + '\0');
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  waitFor(pred, ms = 10000, what = 'event') {
    return new Promise((resolve, reject) => {
      const off = this.on((m) => { if (pred(m)) { off(); clearTimeout(t); resolve(m); } });
      const t = setTimeout(() => { off(); reject(new Error('timed out waiting for ' + what)); }, ms);
    });
  }
}

// ------------------------------------------------------------------- server
function makeCert(dir) {
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '2', '-subj', '/CN=signout-guard-test', '-keyout', key, '-out', cert,
    '-addext', 'subjectAltName=DNS:*.youtube.com,DNS:*.google.com,DNS:example.com'], { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

const hits = [];
function startServer(tls) {
  const read = (f) => readFileSync(join(FIX, f));
  const server = createServer(tls, (req, res) => {
    const host = String(req.headers.host || '').split(':')[0];
    const path = new URL(req.url, 'https://x').pathname;
    hits.push({ host, path });
    const send = (code, type, body) => {
      res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    if (path === '/fixture.css') return send(200, 'text/css', read('fixture.css'));
    if (path === '/fixture.js') return send(200, 'text/javascript', read('fixture.js'));
    if (/^\/logout$/i.test(path)) {
      return send(200, 'text/html', '<!doctype html><title>Signed out (test)</title><p id="signed-out">Signed out (test server)</p>');
    }
    if (path === '/' && host === 'studio.youtube.com') return send(200, 'text/html', read('studio.html'));
    if (path === '/' && host.endsWith('youtube.com')) return send(200, 'text/html', read('youtube.html'));
    if (path.startsWith('/u/0/widget/account') && host === 'ogs.google.com') return send(200, 'text/html', read('ogs.html'));
    if (path === '/' && host === 'www.google.com') return send(200, 'text/html', read('google.html'));
    send(404, 'text/plain', 'not found');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// --------------------------------------------------------------------- page
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
};

const DIALOG_JS = `(() => {
  const host = document.querySelector('signout-guard-root');
  if (!host || !host.shadowRoot) return null;
  const r = host.shadowRoot;
  const d = r.querySelector('.dialog');
  const center = (el) => { const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
  const [cancel, confirm] = r.querySelectorAll('button');
  return {
    title: r.getElementById('sg-title').textContent,
    body: r.getElementById('sg-desc').textContent,
    theme: r.querySelector('.sg').classList.contains('dark') ? 'dark' : 'light',
    background: getComputedStyle(d).backgroundColor,
    role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'),
    labelledBy: d.getAttribute('aria-labelledby'), describedBy: d.getAttribute('aria-describedby'),
    focused: r.activeElement ? r.activeElement.textContent : null,
    hostFocused: document.activeElement === host,
    buttons: [cancel.textContent, confirm.textContent],
    cancel: center(cancel), confirm: center(confirm),
  };
})()`;

const STATE_JS = `({
  fired: (window.__fired || []).slice(),
  signedOut: window.__signedOut,
  windowClicks: window.__pageWindowClicks,
  menuOpen: !!document.querySelector('tp-yt-iron-dropdown[opened]'),
  menuClosed: window.__menuClosed,
  url: location.href,
})`;

async function openPage(cdp, contentJs) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (method, params) => cdp.send(method, params, sessionId);
  const contexts = new Map(); // frameId -> main-world context id
  const guardWorlds = new Map(); // frameId -> id of the isolated world the guard runs in
  let topFrame = null;
  cdp.on((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.executionContextCreated') {
      const c = m.params.context;
      const aux = c.auxData || {};
      if (aux.isDefault) contexts.set(aux.frameId, c.id);
      else if (c.name === 'Sign-out Guard' || c.name === 'signout-guard') guardWorlds.set(aux.frameId, c.id);
    } else if (m.method === 'Runtime.executionContextDestroyed') {
      for (const map of [contexts, guardWorlds]) {
        for (const [f, id] of map) if (id === m.params.executionContextId) map.delete(f);
      }
    } else if (m.method === 'Runtime.executionContextsCleared') {
      contexts.clear();
      guardWorlds.clear();
    }
  });
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  if (contentJs) await s('Page.addScriptToEvaluateOnNewDocument', { source: contentJs, worldName: 'signout-guard' });

  const page = {
    targetId, sessionId, contexts, guardWorlds,
    send: s,
    browser: (method, params) => cdp.send(method, params),
    async goto(url) {
      guardWorlds.clear(); // filled again as the new document's worlds are created
      const loaded = cdp.waitFor((m) => m.sessionId === sessionId && m.method === 'Page.loadEventFired', 15000, 'load of ' + url);
      const r = await s('Page.navigate', { url });
      if (r.errorText) throw new Error(url + ': ' + r.errorText);
      topFrame = r.frameId;
      await loaded;
      await sleep(30);
    },
    frameId: () => topFrame,
    async eval(expression, frameId) {
      const params = { expression, returnByValue: true, awaitPromise: true };
      if (frameId) {
        const id = contexts.get(frameId);
        if (!id) throw new Error('no context for frame ' + frameId);
        params.contextId = id;
      }
      const r = await s('Runtime.evaluate', params);
      if (r.exceptionDetails) throw new Error('eval: ' + ((r.exceptionDetails.exception || {}).description || r.exceptionDetails.text));
      return r.result.value;
    },
    dialog(frameId) { return page.eval(DIALOG_JS, frameId); },
    state(frameId) { return page.eval(STATE_JS, frameId); },
    async center(sel, frameId) {
      const c = await page.eval('(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); if (!el) return null;'
        + ' el.scrollIntoView({ block: "nearest" }); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()', frameId);
      if (!c) throw new Error('not found: ' + sel);
      return c;
    },
    async click(x, y, { button = 'left', clickCount = 1 } = {}) {
      const buttons = button === 'left' ? 1 : button === 'middle' ? 4 : 2;
      await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount });
      await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount });
      await sleep(30);
    },
    async clickSel(sel, opts) { const c = await page.center(sel); await page.click(c.x, c.y, opts); },
    async dblclick(x, y) { await page.click(x, y, { clickCount: 1 }); await page.click(x, y, { clickCount: 2 }); },
    async tap(x, y) {
      await s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(80);
    },
    async press(name, modifiers = 0) {
      const k = KEYS[name];
      await s('Input.dispatchKeyEvent', Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown', modifiers }, k));
      await s('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
      await sleep(30);
    },
    focus(sel, frameId) { return page.eval('document.querySelector(' + JSON.stringify(sel) + ').focus()', frameId); },
    async screenshot(file) {
      const { data } = await s('Page.captureScreenshot', { format: 'png' });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
    close() { return cdp.send('Target.closeTarget', { targetId }); },
  };
  return page;
}

// -------------------------------------------------------------------- tests
let passed = 0;
const failures = [];
const skipped = [];
let n = 0;
async function test(name, fn) {
  n++;
  try {
    await Promise.race([fn(), sleep(30000).then(() => { throw new Error('test timed out'); })]);
    passed++;
    console.log('ok ' + n + ' - ' + name);
  } catch (e) {
    failures.push(name);
    console.log('not ok ' + n + ' - ' + name + '\n  # ' + String(e && e.message || e).split('\n').join('\n  # '));
  }
}
function skip(name, why) { n++; skipped.push(name); console.log('ok ' + n + ' - ' + name + ' # SKIP ' + why); }
function eq(actual, expected, what) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error((what || 'value') + ': expected ' + b + ', got ' + a);
}
function ok(v, what) { if (!v) throw new Error(what || 'expected a truthy value'); }

// The same cases for every copy of an account menu (YouTube, YouTube Studio, light and dark).
async function menuSuite(page, name, url, expect) {
  const item = (n) => 'ytd-compact-link-renderer[data-name="' + n + '"]';
  const LABEL = item('signout') + ' yt-formatted-string';
  const ITEM = item('signout') + ' tp-yt-paper-item';

  await test(name + ': clicking Sign out shows the dialog, the page handler does not run', async () => {
    await page.goto(url);
    const before = await page.state();
    await page.clickSel(LABEL);
    const d = await page.dialog();
    ok(d, 'dialog should be open');
    eq(d.title, expect.title, 'title');
    eq(d.theme, expect.theme, 'theme');
    eq(d.buttons, ['Cancel', 'Sign out'], 'buttons');
    eq([d.role, d.modal, d.labelledBy, d.describedBy], ['alertdialog', 'true', 'sg-title', 'sg-desc'], 'aria');
    eq(d.focused, 'Cancel', 'focused button');
    await sleep(60);
    const st = await page.state();
    eq(st.signedOut, 0, 'sign-outs');
    eq(st.fired, [], 'page handlers that ran');
    eq(st.windowClicks, before.windowClicks, 'page window-capture click listener runs');
    eq(st.menuOpen, true, 'menu still open behind the dialog');
  });

  await test(name + ': Cancel closes it and nothing happens', async () => {
    await page.goto(url);
    await page.clickSel(LABEL);
    const d = await page.dialog();
    await page.click(d.cancel.x, d.cancel.y);
    eq(await page.dialog(), null, 'dialog after Cancel');
    await sleep(60);
    const st = await page.state();
    eq(st.signedOut, 0, 'sign-outs');
    eq(st.fired, [], 'page handlers that ran');
  });

  await test(name + ': Sign out in the dialog runs the real sign-out exactly once', async () => {
    await page.goto(url);
    await page.clickSel(LABEL);
    const d = await page.dialog();
    await sleep(ARM_MS + 150);
    await page.click(d.confirm.x, d.confirm.y);
    eq(await page.dialog(), null, 'dialog after Sign out');
    await sleep(60);
    const st = await page.state();
    eq(st.signedOut, 1, 'sign-outs');
    eq(st.fired, ['signout'], 'page handlers that ran');
  });

  await test(name + ': Esc cancels (and the menu stays open)', async () => {
    await page.goto(url);
    await page.clickSel(LABEL);
    ok(await page.dialog(), 'dialog should be open');
    await page.press('Escape');
    eq(await page.dialog(), null, 'dialog after Esc');
    const st = await page.state();
    eq(st.signedOut, 0, 'sign-outs');
    eq(st.menuOpen, true, 'menu open');
  });

  await test(name + ': a click on the backdrop cancels', async () => {
    await page.goto(url);
    await page.clickSel(LABEL);
    ok(await page.dialog(), 'dialog should be open');
    await sleep(ARM_MS + 150);
    await page.click(30, 690);
    eq(await page.dialog(), null, 'dialog after backdrop click');
    eq((await page.state()).signedOut, 0, 'sign-outs');
  });

  await test(name + ': Enter on the focused item asks first; Enter on Cancel cancels', async () => {
    await page.goto(url);
    await page.focus(ITEM);
    await page.press('Enter');
    const d = await page.dialog();
    ok(d, 'dialog should be open after Enter');
    eq(d.focused, 'Cancel', 'focused button');
    await sleep(60);
    eq((await page.state()).signedOut, 0, 'sign-outs after the first Enter');
    await page.press('Enter');
    eq(await page.dialog(), null, 'dialog after Enter on Cancel');
    await sleep(60);
    eq((await page.state()).signedOut, 0, 'sign-outs');
  });

  await test(name + ': Enter, then Tab to Sign out and Enter, signs out once', async () => {
    await page.goto(url);
    await page.focus(ITEM);
    await page.press('Enter');
    ok(await page.dialog(), 'dialog should be open');
    await page.press('Tab');
    eq((await page.dialog()).focused, 'Sign out', 'focused after Tab');
    await page.press('Enter');
    eq(await page.dialog(), null, 'dialog after confirming');
    await sleep(60);
    const st = await page.state();
    eq(st.signedOut, 1, 'sign-outs');
    eq(st.fired, ['signout'], 'page handlers that ran');
  });

  await test(name + ': Space on the focused item asks first (its keyup does not press Cancel)', async () => {
    await page.goto(url);
    await page.focus(ITEM);
    await page.press('Space');
    ok(await page.dialog(), 'dialog should stay open after Space');
    await sleep(60);
    eq((await page.state()).signedOut, 0, 'sign-outs');
    await page.press('Escape');
    eq(await page.dialog(), null, 'dialog after Esc');
  });

  await test(name + ': Tab and Shift+Tab stay inside the dialog', async () => {
    await page.goto(url);
    await page.clickSel(LABEL);
    const seen = [];
    await page.press('Tab'); seen.push((await page.dialog()).focused);
    await page.press('Tab'); seen.push((await page.dialog()).focused);
    await page.press('Tab', 8); seen.push((await page.dialog()).focused);
    eq(seen, ['Sign out', 'Cancel', 'Sign out'], 'focus order');
    await page.press('Escape');
  });

  await test(name + ': a double-click on Sign out does not confirm', async () => {
    await page.goto(url);
    const c = await page.center(LABEL);
    await page.dblclick(c.x, c.y);
    ok(await page.dialog(), 'dialog should still be open');
    await sleep(60);
    eq((await page.state()).signedOut, 0, 'sign-outs');
  });

  await test(name + ': a middle-click on Sign out asks first and opens no tab', async () => {
    await page.goto(url);
    const before = (await page.browser('Target.getTargets')).targetInfos;
    await page.clickSel(LABEL, { button: 'middle' });
    ok(await page.dialog(), 'dialog should be open');
    await page.press('Escape');
    await sleep(100);
    const after = (await page.browser('Target.getTargets')).targetInfos;
    eq(after.filter((t) => t.type === 'page').length, before.filter((t) => t.type === 'page').length, 'open tabs');
  });

  await test(name + ': other menu items (Switch account, ' + expect.other + ') are not guarded', async () => {
    await page.goto(url);
    await page.clickSel(item('switch') + ' yt-formatted-string');
    eq(await page.dialog(), null, 'dialog after Switch account');
    await page.clickSel(item(expect.otherName) + ' yt-formatted-string');
    eq(await page.dialog(), null, 'dialog after ' + expect.other);
    eq((await page.state()).fired, ['switch', expect.otherName], 'page handlers that ran');
  });
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'signout-guard-test-'));
  const profile = join(work, 'profile');
  mkdirSync(profile);
  const server = await startServer(makeCert(work));
  const port = server.address().port;
  const chrome = findChrome();
  const rules = HOSTS.map((h) => 'MAP ' + h + ' 127.0.0.1:' + port).concat('MAP * ~NOTFOUND').join(', ');
  const flags = [
    '--headless=new', '--remote-debugging-pipe', '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-default-apps',
    '--disable-background-networking', '--disable-component-update', '--disable-domain-reliability',
    '--disable-client-side-phishing-detection', '--no-pings', '--metrics-recording-only',
    '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
    '--use-mock-keychain', '--password-store=basic', '--no-proxy-server',
    '--host-resolver-rules=' + rules, '--ignore-certificate-errors',
    '--window-size=1280,720', '--hide-scrollbars', '--mute-audio',
  ];
  if (mode === 'extension') flags.push('--enable-unsafe-extension-debugging');
  const proc = spawn(chrome, flags, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  const exited = new Promise((r) => proc.on('exit', r));
  const cdp = new CDP(proc);

  let extId = null;
  try {
    const v = await cdp.send('Browser.getVersion');
    if (mode === 'extension') {
      try {
        extId = (await cdp.send('Extensions.loadUnpacked', { path: EXT })).id;
      } catch (e) {
        console.log('# could not load the extension (' + e.message + '); injecting content.js instead');
        mode = 'inject';
      }
    }
    console.log('# ' + v.product + ', ' + (mode === 'extension' ? 'extension loaded unpacked (' + extId + ')' : 'content.js injected into an isolated world'));
    console.log('# test server on 127.0.0.1:' + port + '; every other host name resolves to nothing');
    console.log('TAP version 13');

    const contentJs = mode === 'inject' ? readFileSync(join(EXT, 'content.js'), 'utf8') : null;
    const page = await openPage(cdp, contentJs);
    const YT = 'https://www.youtube.com/';
    const STUDIO = 'https://studio.youtube.com/';

    await test('the guard runs on every YouTube host, Studio and the account switcher (top page and iframe)', async () => {
      for (const u of [YT, 'https://m.youtube.com/', 'https://music.youtube.com/', STUDIO, 'https://ogs.google.com/u/0/widget/account']) {
        await page.goto(u);
        ok(page.guardWorlds.has(page.frameId()), 'guard not running on ' + u);
      }
      await page.goto('https://www.google.com/');
      const tree = (await page.send('Page.getFrameTree')).frameTree;
      const child = (tree.childFrames || [])[0];
      ok(child && page.guardWorlds.has(child.frame.id), 'guard not running in the ogs.google.com iframe');
    });

    // YouTube (desktop), both themes, and YouTube Studio, both themes: same cases.
    await menuSuite(page, 'YouTube dark', YT, { title: 'Sign out of YouTube?', theme: 'dark', other: 'Family Center', otherName: 'family' });
    await menuSuite(page, 'YouTube light', YT + '?theme=light', { title: 'Sign out of YouTube?', theme: 'light', other: 'Family Center', otherName: 'family' });
    await menuSuite(page, 'Studio light', STUDIO, { title: 'Sign out of YouTube Studio?', theme: 'light', other: 'YouTube', otherName: 'youtube' });
    await menuSuite(page, 'Studio dark', STUDIO + '?theme=dark', { title: 'Sign out of YouTube Studio?', theme: 'dark', other: 'YouTube', otherName: 'youtube' });

    const SIGNOUT = 'ytd-compact-link-renderer[data-name="signout"] yt-formatted-string';
    for (const [variant, what] of [['absolute', 'an absolute studio.youtube.com/logout link'],
      ['accounts', 'an accounts.google.com/Logout link'], ['nohref', 'no link at all (text fallback)']]) {
      await test('Studio: Sign out with ' + what + ' is guarded, and confirming signs out once', async () => {
        await page.goto(STUDIO + '?variant=' + variant);
        await page.clickSel(SIGNOUT);
        const d = await page.dialog();
        ok(d, 'dialog should be open');
        eq(d.title, 'Sign out of YouTube Studio?', 'title');
        eq((await page.state()).signedOut, 0, 'sign-outs before confirming');
        await sleep(ARM_MS + 150);
        await page.click(d.confirm.x, d.confirm.y);
        await sleep(60);
        eq((await page.state()).signedOut, 1, 'sign-outs');
      });
    }

    await test('Studio: a dark page without the [dark] attribute still gets the dark dialog', async () => {
      await page.goto(STUDIO + '?theme=bgdark');
      await page.clickSel(SIGNOUT);
      eq((await page.dialog() || {}).theme, 'dark', 'theme');
    });

    await test('YouTube Music: guarded, own title, always the dark dialog', async () => {
      await page.goto('https://music.youtube.com/?theme=light');
      await page.clickSel(SIGNOUT);
      const d = await page.dialog();
      ok(d, 'dialog should be open');
      eq([d.title, d.theme], ['Sign out of YouTube Music?', 'dark'], 'title and theme');
    });

    await test('m.youtube.com: a tap on Sign out asks first; tapping Cancel and Sign out work', async () => {
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      try {
        await page.goto('https://m.youtube.com/');
        const c = await page.center(SIGNOUT);
        await page.tap(c.x, c.y);
        let d = await page.dialog();
        ok(d, 'dialog should be open after a tap');
        eq((await page.state()).signedOut, 0, 'sign-outs after the tap');
        await page.tap(d.cancel.x, d.cancel.y);
        eq(await page.dialog(), null, 'dialog after tapping Cancel');
        await page.tap(c.x, c.y);
        d = await page.dialog();
        ok(d, 'dialog should open again');
        await sleep(ARM_MS + 150);
        await page.tap(d.confirm.x, d.confirm.y);
        await sleep(60);
        eq((await page.state()).signedOut, 1, 'sign-outs');
      } finally {
        await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      }
    });

    await test('text fallback: a "Sign out" menu item with no link is guarded', async () => {
      await page.goto(YT);
      await page.clickSel('#fallback-item');
      const d = await page.dialog();
      ok(d, 'dialog should be open');
      await sleep(ARM_MS + 150);
      await page.click(d.confirm.x, d.confirm.y);
      await sleep(60);
      eq((await page.state()).fired, ['fallback'], 'page handlers that ran');
    });

    await test('not guarded: "Sign out" text in a normal link, a non-YouTube /logout link, a text box', async () => {
      await page.goto(YT);
      await page.clickSel('#video-title span');
      eq(await page.dialog(), null, 'dialog after the video link');
      await page.clickSel('#other-logout');
      eq(await page.dialog(), null, 'dialog after example.com/logout');
      await page.clickSel('#textbox');
      eq(await page.dialog(), null, 'dialog after the text box');
      eq((await page.state()).fired, ['video', 'other', 'textbox'], 'page handlers that ran');
    });

    await test('a plain /logout link: nothing is requested until you confirm, then it navigates', async () => {
      await page.goto(YT);
      const count = () => hits.filter((h) => h.host === 'www.youtube.com' && h.path === '/logout').length;
      const start = count();
      await page.clickSel('#plain-logout');
      const d = await page.dialog();
      ok(d, 'dialog should be open');
      await sleep(200);
      eq(count() - start, 0, '/logout requests before confirming');
      await sleep(ARM_MS);
      const loaded = cdp.waitFor((m) => m.sessionId === page.sessionId && m.method === 'Page.loadEventFired', 10000, 'navigation');
      await page.click(d.confirm.x, d.confirm.y);
      await loaded;
      eq(count() - start, 1, '/logout requests after confirming');
      ok(await page.eval('!!document.getElementById("signed-out")'), 'landed on the signed-out page');
    });

    await test('Google account switcher (ogs.google.com): "Sign out of all accounts" asks first', async () => {
      await page.goto('https://ogs.google.com/u/0/widget/account');
      await page.clickSel('a[data-name="signout"]');
      let d = await page.dialog();
      ok(d, 'dialog should be open');
      eq([d.title, d.theme], ['Sign out of all accounts?', 'light'], 'title and theme');
      await page.click(d.cancel.x, d.cancel.y);
      eq((await page.state()).signedOut, 0, 'sign-outs after Cancel');
      await page.clickSel('a[data-name="signout"]');
      d = await page.dialog();
      await sleep(ARM_MS + 150);
      await page.click(d.confirm.x, d.confirm.y);
      await sleep(60);
      eq((await page.state()).signedOut, 1, 'sign-outs');
      await page.clickSel('a[data-name="add"]');
      eq(await page.dialog(), null, 'dialog after Add another account');
    });

    if (mode === 'extension') {
      await test('the guard does not act on the Google page around the switcher (only inside ogs.google.com)', async () => {
        await page.goto('https://www.google.com/');
        await page.clickSel('#top-signout');
        eq(await page.dialog(), null, 'dialog on www.google.com');
        eq((await page.state()).fired, ['top-signout'], 'page handlers that ran');
      });
    } else {
      skip('the guard does not act on the Google page around the switcher', 'inject mode puts content.js in every frame');
    }

    await test('Google account switcher inside an iframe on a Google page', async () => {
      await page.goto('https://www.google.com/');
      const tree = (await page.send('Page.getFrameTree')).frameTree;
      const frame = tree.childFrames[0].frame.id;
      for (let i = 0; i < 50 && !page.contexts.has(frame); i++) await sleep(50);
      const box = await page.center('#ogs');
      const rect = await page.eval('(() => { const b = document.getElementById("ogs").getBoundingClientRect(); return { x: b.x, y: b.y }; })()');
      const inner = await page.center('a[data-name="signout"]', frame);
      ok(box, 'iframe');
      await page.click(rect.x + inner.x, rect.y + inner.y);
      const d = await page.dialog(frame);
      ok(d, 'dialog should be open inside the iframe');
      eq(d.title, 'Sign out of all accounts?', 'title');
      eq((await page.state(frame)).signedOut, 0, 'sign-outs');
      await page.press('Escape');
      eq(await page.dialog(frame), null, 'dialog after Esc');
      eq((await page.state(frame)).signedOut, 0, 'sign-outs after Esc');
    });

    if (mode === 'extension') {
      await test('options page: turning the guard off lets Sign out through; turning it on brings the dialog back', async () => {
        const opts = await openPage(cdp, null);
        const optionsUrl = 'chrome-extension://' + extId + '/options.html';
        await opts.goto(optionsUrl);
        eq(await opts.eval('document.getElementById("enabled").checked'), true, 'enabled by default');
        await opts.eval('document.getElementById("enabled").click()');
        await sleep(200);
        eq(await opts.eval('new Promise((r) => chrome.storage.sync.get({ enabled: true }, (v) => r(v.enabled)))'), false, 'stored setting');
        await page.goto(YT);
        await page.clickSel(SIGNOUT);
        eq(await page.dialog(), null, 'dialog while turned off');
        eq((await page.state()).signedOut, 1, 'sign-outs while turned off');
        await opts.eval('document.getElementById("enabled").click()');
        await sleep(200);
        await page.goto(YT);
        await page.clickSel(SIGNOUT);
        ok(await page.dialog(), 'dialog should be back');
        await opts.close();
      });
    } else {
      skip('options page toggle', 'needs the real extension (run without --inject)');
    }

    if (SHOTS) {
      await page.goto(YT + '?shot=1');
      await page.clickSel(SIGNOUT);
      await sleep(400);
      await page.screenshot(join(DOCS, 'screenshot-youtube.png'));
      await page.goto(STUDIO + '?shot=1');
      await page.clickSel(SIGNOUT);
      await sleep(400);
      await page.screenshot(join(DOCS, 'screenshot-studio.png'));
      console.log('# screenshots written to docs/');
    }

    const offline = hits.every((h) => HOSTS.includes(h.host));
    console.log('# ' + hits.length + ' requests, all to the local test server: ' + offline);
  } finally {
    await cdp.send('Browser.close').catch(() => {});
    await Promise.race([exited, sleep(5000)]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
    server.close();
    if (!KEEP) rmSync(work, { recursive: true, force: true });
  }

  console.log('1..' + n);
  console.log('# pass ' + passed + ', fail ' + failures.length + (skipped.length ? ', skip ' + skipped.length : ''));
  if (failures.length && stderr) console.log('# chrome stderr (tail):\n# ' + stderr.trim().split('\n').slice(-10).join('\n# '));
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
