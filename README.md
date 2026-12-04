# Sign-out Guard

A small Chrome extension that asks **"Sign out of YouTube?"** before the Sign out item in the account menu does anything. A stray click can no longer log you out.

It covers **YouTube and YouTube Studio**. In Studio's account menu, **Sign out sits right under Switch account**, so it is easy to hit by mistake when you only meant to switch channels. That misclick is the main reason this extension exists.

| YouTube (dark) | YouTube Studio (light) |
|---|---|
| ![The dialog on YouTube, dark theme](docs/screenshot-youtube.png) | ![The dialog on YouTube Studio, light theme](docs/screenshot-studio.png) |

*Screenshots come from the test fixtures (local copies of the menus), not from the live sites.*

## What it covers

- **YouTube** (www.youtube.com) in the dark and light themes.
- **YouTube Studio** (studio.youtube.com). The dialog says "Sign out of YouTube Studio?" and follows Studio's light or dark theme.
- **YouTube Music** (music.youtube.com) and the **mobile site** (m.youtube.com).
- Bonus: **Google's account switcher** panel (ogs.google.com, the one Google sites show in a frame), where "Sign out of all accounts" now asks first too.
- Every way of pressing Sign out: mouse click, middle-click, **Enter** or **Space** on a focused item, and taps.

Everything else in the menu (Switch account, Google Account, Settings, …) works exactly as before.

## Install (Load unpacked)

1. Download this repo (Code → Download ZIP, then unzip) or clone it: `git clone https://github.com/NaviRamyle/youtube-signout-guard`.
2. Open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the **`extension`** folder.

That's it. Needs Chrome 105 or newer; Edge, Brave and other Chromium browsers work the same way.

To pause it without removing it: **Details → Extension options**, then untick **Ask before signing out**.

## How it works

- A content script runs at `document_start` on the YouTube hosts and in the account-switcher frame. It adds **capture-phase listeners on `window`** before the page adds any of its own, so it sees clicks and key presses first.
- It recognises the sign-out item **by its link**: `/logout` on YouTube, or `accounts.google.com/Logout`. If there is no link, it falls back to a menu item whose whole text is "Sign out" (English only).
- It stops that event (`preventDefault` + `stopImmediatePropagation`), so YouTube's own handler never sees it, and shows a dialog instead.
- The dialog lives in a **shadow root**, so the page's styles can't change it. It matches the theme (YouTube's `dark` attribute, otherwise the page's background colour), is a `role="alertdialog"` with **Cancel focused**, keeps Tab inside, and closes on **Esc** or a click outside. While it is open the page gets no input at all. A fast double-click on the menu item can't confirm by accident: clicks on the dialog's Sign out button in its first half second are ignored. If the dialog can't be shown for some reason, it falls back to the browser's own `confirm()`.
- **Sign out** replays your original click on the same element, so YouTube's own sign-out runs exactly as it would have. A middle-click opens the sign-out link in a new tab, as you asked.
- **Cancel** does nothing. The menu even stays open.

## Privacy

- No data collected, no analytics, no network requests, no remote code.
- The only permission is `storage`, used to remember the on/off setting.
- The content script only runs on `www.youtube.com`, `m.youtube.com`, `music.youtube.com`, `studio.youtube.com` and `ogs.google.com`.

## Tests

```sh
node test/run.mjs                 # loads the real extension (Load unpacked over the DevTools protocol)
node test/run.mjs --inject        # injects content.js instead, for browsers that can't load extensions that way
node test/run.mjs --screenshots   # also refreshes docs/screenshot-*.png
CHROME_PATH=/path/to/chrome node test/run.mjs
```

Needs Node 18+, `openssl` and Chrome. The runner starts a **throwaway headless Chrome with a temporary profile** and a local HTTPS server that serves copies of the menus (`test/fixtures`) as www.youtube.com, studio.youtube.com, ogs.google.com and so on. Chrome's host resolver sends only those names to the local server and **every other name to nowhere**, so no request leaves your machine and no real site is opened. Small scripts stand in for YouTube's own handlers so the tests can tell whether a click got through.

What is checked, on YouTube (dark and light) and YouTube Studio (light and dark) alike:

- A click on Sign out shows the dialog with the right title and theme, and the page's handler does not run.
- Cancel → nothing happens. Sign out → the page's sign-out runs exactly once.
- Esc and a backdrop click cancel.
- Enter and Space on the focused item ask first. Enter on Cancel cancels; Tab to Sign out + Enter signs out once.
- Tab and Shift+Tab stay inside the dialog. A double-click doesn't confirm. A middle-click asks first and opens no tab.
- Switch account and the other items are not guarded.

Plus: Studio with an absolute `/logout` link, an `accounts.google.com/Logout` link and no link at all; Studio dark without the `dark` attribute; YouTube Music; taps on m.youtube.com; the text fallback; things that must *not* be guarded (a "Sign out" video title, a non-YouTube `/logout` link, a text box); a plain `/logout` link that makes no request until you confirm; the Google account switcher on its own and inside an iframe; and the options toggle.

Last run (2026-12-04): **62/62 passed** in Chrome 158 with the extension loaded unpacked, and **60/60 passed (2 skipped)** in inject mode in chrome-headless-shell 157.

## Known limits

- Tested against **copies** of the YouTube and Studio menus, not the live sites (the tests never sign in to anything). The copies follow YouTube's real markup (`ytd-multi-page-menu-renderer` / `ytd-compact-link-renderer`, which Studio reuses inside `ytcp-popup-container`), but Studio's exact sign-out link wasn't confirmed live. The guard catches `/logout`, `accounts.google.com/Logout`, and as a last resort the text "Sign out".
- The text fallback is English only. In other languages it relies on the link, which YouTube uses today.
- Right-click → "Open link in new tab" on Sign out isn't guarded; that menu belongs to the browser, not the page.
- The Google account switcher's markup isn't public, so that part is best effort.
- If YouTube changes how Sign out works, the guard may miss it until it is updated. Issues welcome.

## License

[MIT](LICENSE)
