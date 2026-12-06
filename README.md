# Feeds: a PWA RSS reader

An installable, offline-capable RSS / Atom / JSON Feed reader. It's plain HTML, CSS and JavaScript modules with no build step and no dependencies, plus a ~250-line Node server.

## Run it

```sh
npm start          # http://localhost:8080
npm run dev        # same, restarts on server.js changes
```

Requires Node 18+. Settings: `PORT` (default `8080`), `HOST` (default `0.0.0.0`).

## Features

- **Formats:** RSS 2.0, RSS 1.0 (RDF), Atom and JSON Feed. Tolerates common malformed XML (bare `&`, HTML entities) and non-UTF-8 encodings.
- **Feed discovery:** paste a website address and the feed is found from `<link rel="alternate">` or common paths (`/feed`, `/rss.xml`, …).
- **Reading:** a three-pane layout on desktop and a single pane with a slide-out drawer on mobile. Unread-only toggle, a Today view, stars, mark all read (with undo), and podcast/video players for enclosures.
- **Offline:** the app shell is precached by the service worker and every article is stored in IndexedDB, so everything you've fetched can be read offline.
- **Installable:** web app manifest with regular and maskable icons, an Install button, an unread count on the app badge, and a share target (share a link to the app to subscribe to it).
- **OPML import/export**, feed renaming and unsubscribing (✎ button in the list header, or double-click a feed).
- **Auto-refresh** on an interval and when the app comes back into view or back online.
- **Keyboard:** `j`/`k` next/previous, `s` star, `m` toggle read, `o` open original, `r` refresh, `a` add feed, `u` unread-only toggle, `Shift+A` mark all read, `Esc` back.

## How it fits together

```
server.js            static file server + GET /api/feed?url=… proxy
public/
  index.html         app shell (strict CSP: no inline scripts or styles)
  styles.css         light/dark theme, responsive layout
  sw.js              service worker (precaches the shell)
  manifest.webmanifest
  js/app.js          state, rendering, fetching, refresh, dialogs
  js/parser.js       RSS/Atom/JSON Feed parsing + feed discovery
  js/sanitize.js     allowlist HTML sanitizer for article content
  js/db.js           IndexedDB wrapper
```

### Why there's a server

Browsers block cross-origin requests unless the other site allows them (CORS), and most feeds don't. `server.js` fetches feeds for the app. It:

- refuses private, loopback and link-local addresses, checks again after every redirect, and checks the IP it actually connects to, which prevents DNS rebinding (set `ALLOW_PRIVATE_NETWORKS=1` to read feeds on your LAN);
- limits responses to 5 MB, gives up after 15 s, and rate-limits each client to 120 requests a minute.

The proxy URL can be changed in **Settings**. If you host `public/` as a static site (GitHub Pages, Netlify, …), point the setting at any proxy that takes `{url}`. You can also leave it empty, but then only feeds that send CORS headers will load. If the proxy isn't reachable, the app tries a direct request.

### Security

Feed content is untrusted. The sanitizer parses it in an inert document and keeps only an allowlist of tags and attributes. It allows only `http(s)` (and `mailto:` for links) URLs, turns `<iframe>`s into plain links, and resolves relative URLs against the article. The page's Content-Security-Policy (`script-src 'self'`) blocks script as a second layer.

## Deploying

A PWA must be served over **HTTPS** (except on `localhost`) for the service worker and installation to work. Any Node host works (Fly.io, Render, Railway, a VPS behind Caddy, …): run `node server.js` and pass `PORT` if the platform gives you one.

## Developing

- Bump `VERSION` in `public/sw.js` whenever you change a shell file. Open copies of the app then show a "new version available" prompt. During development you can tick "Update on reload" in DevTools → Application → Service Workers instead.
- All data lives in the browser (IndexedDB database `rss-reader`). Clear site data to start fresh.
