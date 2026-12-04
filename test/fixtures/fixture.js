/*
 * Stand-ins for YouTube's own (Polymer) handlers, so the tests can tell
 * whether a click got through. Loaded by the fixture pages, main world.
 */
(() => {
  const q = new URLSearchParams(location.search);
  const html = document.documentElement;
  if (q.get('theme') === 'light') html.removeAttribute('dark');
  if (q.get('theme') === 'dark') html.setAttribute('dark', '');
  // A dark page with no [dark] attribute: the guard must read the background colour.
  if (q.get('theme') === 'bgdark') { html.removeAttribute('dark'); document.body.style.background = '#1f1f1f'; }
  if (q.has('shot')) html.classList.add('shot');

  window.__fired = [];
  window.__signedOut = 0;
  window.__pageWindowClicks = 0;
  window.__menuClosed = 0;

  // A page capture listener on window, added after the content script's.
  window.addEventListener('click', () => { window.__pageWindowClicks++; }, true);

  const dropdown = document.querySelector('tp-yt-iron-dropdown');
  const avatar = document.getElementById('avatar-btn');
  if (dropdown && avatar) {
    const setOpen = (on) => { dropdown.toggleAttribute('opened', on); if (!on) window.__menuClosed++; };
    avatar.addEventListener('click', () => setOpen(!dropdown.hasAttribute('opened')));
    // iron-overlay-manager stand-in: an outside click or Escape closes the menu.
    document.addEventListener('click', (e) => {
      const p = e.composedPath();
      if (dropdown.hasAttribute('opened') && !p.includes(dropdown) && !p.includes(avatar)) setOpen(false);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && dropdown.hasAttribute('opened')) setOpen(false);
    }, true);
  }

  // Studio fixture variants for the Sign out link.
  const signout = document.querySelector('ytd-compact-link-renderer[data-name="signout"] a#endpoint');
  const variant = q.get('variant');
  if (signout && variant === 'nohref') signout.removeAttribute('href');
  if (signout && variant === 'accounts') signout.setAttribute('href', 'https://accounts.google.com/Logout?continue=' + encodeURIComponent(location.origin + '/'));
  if (signout && variant === 'absolute') signout.setAttribute('href', location.origin + '/logout');

  // ytd-compact-link-renderer stand-in: handles its own clicks like YouTube's endpoint code.
  for (const item of document.querySelectorAll('ytd-compact-link-renderer')) {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      window.__fired.push(item.dataset.name);
      if (item.dataset.name === 'signout') window.__signedOut++;
    });
  }

  // tp-yt-paper-item stand-in (iron-button-state): Enter clicks, Space clicks on keyup.
  for (const pi of document.querySelectorAll('tp-yt-paper-item')) {
    let pressed = false;
    pi.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') setTimeout(() => pi.click(), 1);
      else if (e.key === ' ') { pressed = true; e.preventDefault(); }
    });
    pi.addEventListener('keyup', (e) => {
      if (e.key === ' ' && pressed) { pressed = false; setTimeout(() => pi.click(), 1); }
    });
  }

  // Google account switcher stand-in: links record and stay on the page.
  for (const a of document.querySelectorAll('a[data-name]')) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      window.__fired.push(a.dataset.name);
      if (a.dataset.name === 'signout') window.__signedOut++;
    });
  }

  // Test-only extras.
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
  on('fallback-item', () => window.__fired.push('fallback'));
  on('other-logout', (e) => { e.preventDefault(); window.__fired.push('other'); });
  on('video-title', (e) => { e.preventDefault(); window.__fired.push('video'); });
  on('textbox', () => window.__fired.push('textbox'));
})();
