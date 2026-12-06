import * as db from './db.js';
import { parseFeed, discoverFeedLinks, hostOf, escapeHtml, NotAFeedError } from './parser.js';
import { sanitizeHtml } from './sanitize.js';

// ---------- state ----------

const DEFAULT_SETTINGS = { proxy: 'api/feed?url={url}', refreshMinutes: 30, keepPerFeed: 300, unreadOnly: true };

const state = {
  feeds: new Map(), // id -> feed
  articles: new Map(), // id -> article
  settings: { ...DEFAULT_SETTINGS },
  view: 'all', // 'all' | 'today' | 'starred' | 'feed:<id>'
  listIds: [], // snapshot of the current list, so items don't vanish as they're read
  currentId: null,
  refreshing: false,
  editingFeedId: null,
};

// ---------- tiny DOM helpers ----------

const $ = (sel) => document.querySelector(sel);

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

const els = {
  app: $('#app'),
  smartList: $('#smart-list'),
  feedList: $('#feed-list'),
  feedEmpty: $('#feed-empty'),
  articleList: $('#article-list'),
  listEmpty: $('#list-empty'),
  listTitle: $('#list-title'),
  reader: $('#reader'),
  status: $('#status'),
  refreshBtn: $('#refresh-btn'),
  unreadToggle: $('#unread-toggle'),
  editFeedBtn: $('#edit-feed-btn'),
  starBtn: $('#star-btn'),
  readBtn: $('#read-btn'),
  openBtn: $('#open-btn'),
  shareBtn: $('#share-btn'),
  scrim: $('#scrim'),
  toast: $('#toast'),
};

// ---------- formatting ----------

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });

function relativeTime(ts) {
  if (!ts) return '';
  const diff = (ts - Date.now()) / 1000;
  const abs = Math.abs(diff);
  if (abs < 60) return 'now';
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (abs < 86400 * 7) return rtf.format(Math.round(diff / 86400), 'day');
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: abs > 86400 * 300 ? 'numeric' : undefined });
}

const feedTitle = (feed) => feed?.customTitle || feed?.title || hostOf(feed?.url || '');
const articleDate = (a) => a.published || a.firstSeen;

function avatar(feed) {
  const name = feedTitle(feed);
  let hash = 0;
  for (const ch of feed.id) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  const el = h('span', { class: 'avatar', 'aria-hidden': 'true' }, (name.match(/[\p{L}\p{N}]/u)?.[0] || '?').toUpperCase());
  el.style.background = `hsl(${Math.abs(hash) % 360} 55% 48%)`;
  return el;
}

// ---------- toast & status ----------

let toastTimer;
function toast(message, { action, onAction, duration = 4000 } = {}) {
  clearTimeout(toastTimer);
  $('#toast-text').textContent = message;
  const btn = $('#toast-action');
  btn.hidden = !action;
  btn.textContent = action || '';
  btn.onclick = () => { els.toast.hidden = true; onAction?.(); };
  els.toast.hidden = false;
  if (duration) toastTimer = setTimeout(() => { els.toast.hidden = true; }, duration);
}

function setStatus(text) {
  els.status.textContent = text;
}

// ---------- fetching ----------

function decodeBody(buffer, contentType) {
  const bytes = new Uint8Array(buffer);
  let charset = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (!charset) {
    const head = new TextDecoder('ascii').decode(bytes.slice(0, 200));
    charset = /<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(head)?.[1];
  }
  try { return new TextDecoder(charset || 'utf-8').decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

async function fetchVia(requestUrl, originalUrl, viaProxy) {
  let res;
  try {
    res = await fetch(requestUrl, { cache: 'no-store', signal: AbortSignal.timeout(25000) });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? 'Timed out' : viaProxy ? 'Could not reach the feed proxy' : 'Network error (the site may block cross-site requests; try configuring a proxy)');
  }
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try { message = (await res.json()).error || message; } catch { /* not json */ }
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  const text = decodeBody(await res.arrayBuffer(), res.headers.get('content-type'));
  const finalUrl = viaProxy ? res.headers.get('x-final-url') || originalUrl : res.url || originalUrl;
  return { text, finalUrl, contentType: res.headers.get('content-type') || '' };
}

/** Fetch a URL through the configured proxy, falling back to a direct request. */
async function fetchText(url) {
  const proxy = state.settings.proxy.trim();
  if (!proxy) return fetchVia(url, url, false);
  const proxied = proxy.includes('{url}') ? proxy.replace('{url}', encodeURIComponent(url)) : proxy + encodeURIComponent(url);
  try {
    return await fetchVia(proxied, url, true);
  } catch (e) {
    // The proxy answered with a real upstream error: don't bother going direct.
    if (e.status && e.status !== 404 && e.status !== 405) throw e;
    try { return await fetchVia(url, url, false); } catch { throw e; }
  }
}

function normalizeUrl(input) {
  let value = input.trim();
  if (!value) throw new Error('Enter a URL');
  value = value.replace(/^feed:(\/\/)?/i, '');
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https URLs are supported');
  return url.href;
}

/** Resolve a user-entered URL to an actual feed, discovering it from an HTML page if needed. */
async function resolveFeed(input) {
  const url = normalizeUrl(input);
  const { text, finalUrl } = await fetchText(url);
  try {
    return { url: finalUrl, parsed: parseFeed(text, finalUrl) };
  } catch (e) {
    if (!(e instanceof NotAFeedError)) throw e;
  }
  const origin = new URL(finalUrl).origin;
  const candidates = [
    ...discoverFeedLinks(text, finalUrl),
    ...['/feed', '/rss', '/feed.xml', '/rss.xml', '/atom.xml', '/index.xml'].map((p) => origin + p),
  ];
  for (const candidate of [...new Set(candidates)]) {
    try {
      const res = await fetchText(candidate);
      return { url: res.finalUrl, parsed: parseFeed(res.text, res.finalUrl) };
    } catch { /* try next */ }
  }
  throw new Error('No feed found at that address');
}

// ---------- data updates ----------

function articleId(feedId, item) {
  return `${feedId}\n${item.guid || item.link || item.title}`;
}

/** Merge freshly parsed items into a feed's stored articles. Returns the number of new items. */
async function mergeItems(feed, parsed) {
  const now = Date.now();
  const changed = [];
  const seen = new Set();
  let added = 0;
  for (const item of parsed.items) {
    const id = articleId(feed.id, item);
    if (seen.has(id)) continue;
    seen.add(id);
    const existing = state.articles.get(id);
    if (existing) {
      if (existing.title !== item.title || existing.content !== item.content || existing.link !== item.link) {
        const updated = { ...existing, ...item, published: item.published || existing.published, read: existing.read, starred: existing.starred };
        state.articles.set(id, updated);
        changed.push(updated);
      }
    } else {
      const article = { id, feedId: feed.id, ...item, read: false, starred: false, firstSeen: now };
      state.articles.set(id, article);
      changed.push(article);
      added += 1;
    }
  }
  await db.putMany('articles', changed);

  // Retention: drop the oldest read, unstarred articles that are no longer in the feed.
  const own = [...state.articles.values()].filter((a) => a.feedId === feed.id).sort((a, b) => articleDate(b) - articleDate(a));
  const removable = own.slice(state.settings.keepPerFeed).filter((a) => !a.starred && !seen.has(a.id));
  for (const a of removable) state.articles.delete(a.id);
  await db.deleteMany('articles', removable.map((a) => a.id));
  return added;
}

async function refreshFeed(feed) {
  try {
    const { text, finalUrl } = await fetchText(feed.url);
    const parsed = parseFeed(text, finalUrl);
    Object.assign(feed, {
      title: parsed.title || feed.title,
      siteUrl: parsed.siteUrl || feed.siteUrl,
      description: parsed.description || feed.description,
      lastFetched: Date.now(),
      lastError: null,
    });
    const added = await mergeItems(feed, parsed);
    await db.put('feeds', feed);
    return added;
  } catch (e) {
    feed.lastError = e.message;
    feed.lastFetched = Date.now();
    await db.put('feeds', feed);
    return 0;
  }
}

async function refreshAll({ quiet = false } = {}) {
  if (state.refreshing || !state.feeds.size) return;
  if (!navigator.onLine) {
    if (!quiet) toast("You're offline");
    return;
  }
  state.refreshing = true;
  els.refreshBtn.classList.add('spinning');
  const queue = [...state.feeds.values()];
  const total = queue.length;
  let done = 0;
  let added = 0;
  setStatus(`Refreshing 0/${total}…`);
  const worker = async () => {
    while (queue.length) {
      const feed = queue.shift();
      added += await refreshFeed(feed);
      done += 1;
      setStatus(`Refreshing ${done}/${total}…`);
      renderSidebar();
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, total) }, worker));
  state.refreshing = false;
  els.refreshBtn.classList.remove('spinning');
  await db.setMeta('lastRefresh', Date.now());
  setStatus(`Updated ${relativeTime(Date.now())}`);
  updateList();
  const failed = [...state.feeds.values()].filter((f) => f.lastError).length;
  if (!quiet || added) {
    toast(`${added ? `${added} new article${added === 1 ? '' : 's'}` : 'No new articles'}${failed ? ` · ${failed} feed${failed === 1 ? '' : 's'} failed` : ''}`);
  }
}

async function addFeed(input) {
  const { url, parsed } = await resolveFeed(input);
  if (state.feeds.has(url)) {
    selectView(`feed:${url}`);
    return { existing: true, feed: state.feeds.get(url) };
  }
  const feed = {
    id: url,
    url,
    title: parsed.title,
    siteUrl: parsed.siteUrl,
    description: parsed.description,
    addedAt: Date.now(),
    lastFetched: Date.now(),
    lastError: null,
  };
  state.feeds.set(feed.id, feed);
  await db.put('feeds', feed);
  await mergeItems(feed, parsed);
  selectView(`feed:${feed.id}`);
  return { existing: false, feed };
}

async function setRead(ids, read) {
  const changed = [];
  for (const id of ids) {
    const a = state.articles.get(id);
    if (a && a.read !== read) { a.read = read; changed.push(a); }
  }
  if (!changed.length) return [];
  await db.putMany('articles', changed);
  renderSidebar();
  for (const a of changed) updateListItem(a.id);
  if (changed.some((a) => a.id === state.currentId)) renderReaderToolbar();
  updateBadge();
  return changed.map((a) => a.id);
}

async function toggleStar(id) {
  const a = state.articles.get(id);
  if (!a) return;
  a.starred = !a.starred;
  await db.put('articles', a);
  renderSidebar();
  updateListItem(id);
  if (id === state.currentId) renderReaderToolbar();
}

async function markAllRead() {
  const ids = articlesForView(state.view).filter((a) => !a.read).map((a) => a.id);
  if (!ids.length) return toast('Nothing to mark');
  const changed = await setRead(ids, true);
  toast(`Marked ${changed.length} as read`, { action: 'Undo', onAction: () => setRead(changed, false) });
}

async function deleteFeed(id) {
  await db.deleteFeed(id);
  state.feeds.delete(id);
  for (const [aid, a] of state.articles) if (a.feedId === id) state.articles.delete(aid);
  if (state.view === `feed:${id}`) state.view = 'all';
  if (state.currentId && !state.articles.has(state.currentId)) state.currentId = null;
  renderAll();
}

// ---------- views ----------

function articlesForView(view) {
  const all = [...state.articles.values()];
  if (view === 'starred') return all.filter((a) => a.starred);
  if (view === 'today') {
    const since = Date.now() - 86400000;
    return all.filter((a) => articleDate(a) >= since);
  }
  if (view.startsWith('feed:')) {
    const id = view.slice(5);
    return all.filter((a) => a.feedId === id);
  }
  return all;
}

function computeList() {
  let items = articlesForView(state.view);
  // Starred view always shows everything starred, read or not.
  if (state.settings.unreadOnly && state.view !== 'starred') {
    items = items.filter((a) => !a.read || a.id === state.currentId);
  }
  items.sort((a, b) => articleDate(b) - articleDate(a));
  state.listIds = items.map((a) => a.id);
}

function viewTitle(view) {
  if (view === 'all') return 'All items';
  if (view === 'today') return 'Today';
  if (view === 'starred') return 'Starred';
  return feedTitle(state.feeds.get(view.slice(5)));
}

function selectView(view) {
  state.view = view;
  closeDrawer();
  updateList({ scrollTop: true });
  renderSidebar();
  history.replaceState(history.state, '', `#${encodeURIComponent(view)}`);
}

function updateList({ scrollTop = false } = {}) {
  computeList();
  renderList();
  if (scrollTop) els.articleList.scrollTop = 0;
}

// ---------- rendering ----------

function navItem({ view, label, count, glyph, feed }) {
  const btn = h('button', {
    class: `nav-item${state.view === view ? ' active' : ''}${feed?.lastError ? ' has-error' : ''}`,
    dataset: { view },
    title: feed?.lastError ? `Last refresh failed: ${feed.lastError}` : label,
  },
  feed ? avatar(feed) : h('span', { class: 'glyph', 'aria-hidden': 'true' }, glyph),
  h('span', { class: 'label' }, label),
  count ? h('span', { class: 'count' }, String(count)) : null);
  if (state.view === view) btn.setAttribute('aria-current', 'page');
  return h('li', {}, btn);
}

function renderSidebar() {
  const unreadByFeed = new Map();
  let unreadTotal = 0;
  let unreadToday = 0;
  let starred = 0;
  const since = Date.now() - 86400000;
  for (const a of state.articles.values()) {
    if (a.starred) starred += 1;
    if (a.read) continue;
    unreadTotal += 1;
    if (articleDate(a) >= since) unreadToday += 1;
    unreadByFeed.set(a.feedId, (unreadByFeed.get(a.feedId) || 0) + 1);
  }
  els.smartList.replaceChildren(
    navItem({ view: 'all', label: 'All items', count: unreadTotal, glyph: '≡' }),
    navItem({ view: 'today', label: 'Today', count: unreadToday, glyph: '◷' }),
    navItem({ view: 'starred', label: 'Starred', count: starred, glyph: '★' }),
  );
  const feeds = [...state.feeds.values()].sort((a, b) => feedTitle(a).localeCompare(feedTitle(b), undefined, { sensitivity: 'base' }));
  els.feedList.replaceChildren(...feeds.map((feed) => navItem({ view: `feed:${feed.id}`, label: feedTitle(feed), count: unreadByFeed.get(feed.id), feed })));
  els.feedEmpty.hidden = feeds.length > 0;
  els.listTitle.textContent = viewTitle(state.view);
  document.title = unreadTotal ? `(${unreadTotal}) Feeds` : 'Feeds';
}

function listItem(a) {
  const feed = state.feeds.get(a.feedId);
  return h('li', {},
    h('button', {
      class: `article-item${a.read ? '' : ' unread'}${a.id === state.currentId ? ' active' : ''}`,
      dataset: { id: a.id },
    },
    h('div', { class: 'meta' },
      h('span', { class: 'feed' }, feedTitle(feed)),
      a.starred ? h('span', { class: 'star', 'aria-label': 'Starred' }, '★') : null,
      h('time', { datetime: new Date(articleDate(a)).toISOString() }, relativeTime(articleDate(a)))),
    h('div', { class: 'title' }, a.title || '(untitled)'),
    a.summary ? h('p', { class: 'summary' }, a.summary) : null));
}

function renderList() {
  const items = state.listIds.map((id) => state.articles.get(id)).filter(Boolean);
  els.articleList.replaceChildren(...items.slice(0, 1000).map(listItem));
  els.listTitle.textContent = viewTitle(state.view);
  const isFeed = state.view.startsWith('feed:');
  els.editFeedBtn.hidden = !isFeed;
  els.unreadToggle.setAttribute('aria-pressed', String(state.settings.unreadOnly));
  els.unreadToggle.title = state.settings.unreadOnly ? 'Showing unread only (u)' : 'Showing all articles (u)';

  if (!items.length) {
    let message;
    if (!state.feeds.size) message = 'Add your first feed to get started.';
    else if (state.view === 'starred') message = 'Star articles to save them here.';
    else if (state.settings.unreadOnly) message = 'All caught up!';
    else message = 'No articles yet.';
    const feed = isFeed ? state.feeds.get(state.view.slice(5)) : null;
    els.listEmpty.replaceChildren(...[
      h('p', {}, message),
      feed?.lastError ? h('p', { class: 'error' }, `Last refresh failed: ${feed.lastError}`) : null,
      state.feeds.size ? null : h('button', { class: 'primary-btn', onclick: () => openAddDialog() }, 'Add a feed'),
    ].filter(Boolean));
  }
  els.listEmpty.hidden = items.length > 0;
  els.articleList.hidden = !items.length;
}

function updateListItem(id) {
  const btn = els.articleList.querySelector(`[data-id="${CSS.escape(id)}"]`);
  const a = state.articles.get(id);
  if (btn && a) btn.parentElement.replaceWith(listItem(a));
}

function renderReaderToolbar() {
  const a = state.articles.get(state.currentId);
  for (const btn of [els.starBtn, els.readBtn, els.openBtn, els.shareBtn, $('#prev-btn'), $('#next-btn')]) {
    btn.toggleAttribute('disabled', !a);
  }
  els.starBtn.setAttribute('aria-pressed', String(!!a?.starred));
  els.starBtn.title = a?.starred ? 'Unstar (s)' : 'Star (s)';
  els.readBtn.title = a?.read ? 'Mark unread (m)' : 'Mark read (m)';
  els.readBtn.setAttribute('aria-label', els.readBtn.title);
  if (a?.link) els.openBtn.href = a.link; else els.openBtn.removeAttribute('href');
  els.shareBtn.hidden = !(navigator.share && a?.link);
}

function renderReader() {
  const a = state.articles.get(state.currentId);
  renderReaderToolbar();
  if (!a) {
    els.reader.replaceChildren(h('p', { class: 'reader-empty' }, state.feeds.size ? 'Select an article to read.' : 'Welcome! Add a feed to get started.'));
    return;
  }
  const feed = state.feeds.get(a.feedId);
  const date = articleDate(a);
  const byline = [a.author, date ? dateFmt.format(date) : null].filter(Boolean).join(' · ');

  let enclosure = null;
  if (a.enclosure?.url) {
    const type = a.enclosure.type || '';
    const media = /^audio\//.test(type) || /\.(mp3|m4a|ogg|opus|aac)(\?|$)/i.test(a.enclosure.url)
      ? h('audio', { controls: true, preload: 'none', src: a.enclosure.url })
      : /^video\//.test(type) ? h('video', { controls: true, preload: 'none', src: a.enclosure.url })
        : null;
    if (media) enclosure = h('div', { class: 'reader-enclosure' }, media);
  }

  const content = h('div', { class: 'content' });
  content.append(sanitizeHtml(a.content || (a.summary ? `<p>${escapeHtml(a.summary)}</p>` : ''), a.link || feed?.siteUrl || feed?.url));

  els.reader.replaceChildren(...[
    h('div', { class: 'reader-feed' }, feedTitle(feed)),
    h('h1', { class: 'reader-title' }, a.link ? h('a', { href: a.link, target: '_blank', rel: 'noopener noreferrer' }, a.title || '(untitled)') : a.title || '(untitled)'),
    byline ? h('div', { class: 'reader-byline' }, byline) : null,
    enclosure,
    content,
    a.link ? h('div', { class: 'reader-footer' }, h('a', { href: a.link, target: '_blank', rel: 'noopener noreferrer' }, 'Read on the original site →')) : null,
  ].filter(Boolean));
  els.reader.scrollTop = 0;
}

function renderAll() {
  renderSidebar();
  updateList();
  renderReader();
  updateBadge();
}

function updateBadge() {
  if (!('setAppBadge' in navigator)) return;
  let unread = 0;
  for (const a of state.articles.values()) if (!a.read) unread += 1;
  (unread ? navigator.setAppBadge(unread) : navigator.clearAppBadge()).catch(() => {});
}

// ---------- navigation ----------

const isNarrow = () => matchMedia('(max-width: 900px)').matches;

function openArticle(id, { push = true } = {}) {
  if (!state.articles.has(id)) return;
  const prev = state.currentId;
  state.currentId = id;
  if (prev) updateListItem(prev);
  updateListItem(id);
  renderReader();
  setRead([id], true);
  const btn = els.articleList.querySelector(`[data-id="${CSS.escape(id)}"]`);
  btn?.scrollIntoView({ block: 'nearest' });
  if (isNarrow() && els.app.dataset.pane !== 'reader') {
    els.app.dataset.pane = 'reader';
    if (push) history.pushState({ pane: 'reader' }, '');
  }
  if (!isNarrow()) els.reader.focus({ preventScroll: true });
}

function step(delta) {
  const ids = state.listIds;
  if (!ids.length) return;
  const index = ids.indexOf(state.currentId);
  const next = index === -1 ? (delta > 0 ? 0 : ids.length - 1) : index + delta;
  if (next >= 0 && next < ids.length) openArticle(ids[next], { push: false });
}

function backToList() {
  if (history.state?.pane === 'reader') history.back();
  else els.app.dataset.pane = 'list';
}

function openDrawer() {
  els.app.classList.add('drawer-open');
  els.scrim.hidden = false;
}
function closeDrawer() {
  els.app.classList.remove('drawer-open');
  els.scrim.hidden = true;
}

window.addEventListener('popstate', (e) => {
  els.app.dataset.pane = e.state?.pane === 'reader' ? 'reader' : 'list';
});

// ---------- dialogs ----------

function openAddDialog(prefill = '') {
  const dialog = $('#add-dialog');
  $('#add-url').value = prefill;
  $('#add-error').hidden = true;
  dialog.showModal();
  $('#add-url').focus();
}

$('#add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = $('#add-submit');
  const error = $('#add-error');
  error.hidden = true;
  submit.disabled = true;
  submit.textContent = 'Finding feed…';
  try {
    const { existing, feed } = await addFeed($('#add-url').value);
    $('#add-dialog').close();
    toast(existing ? `Already subscribed to ${feedTitle(feed)}` : `Subscribed to ${feedTitle(feed)}`);
  } catch (err) {
    error.textContent = err.message || 'Could not add that feed';
    error.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = 'Add';
  }
});

function openFeedDialog(id) {
  const feed = state.feeds.get(id);
  if (!feed) return;
  state.editingFeedId = id;
  $('#feed-title').value = feedTitle(feed);
  $('#feed-url').value = feed.url;
  $('#feed-error').textContent = feed.lastError ? `Last refresh failed: ${feed.lastError}` : '';
  $('#feed-error').hidden = !feed.lastError;
  $('#feed-dialog').showModal();
}

$('#feed-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const feed = state.feeds.get(state.editingFeedId);
  if (feed) {
    const title = $('#feed-title').value.trim();
    feed.customTitle = title && title !== feed.title ? title : null;
    await db.put('feeds', feed);
    renderSidebar();
    renderList();
  }
  $('#feed-dialog').close();
});

$('#feed-delete').addEventListener('click', async () => {
  const feed = state.feeds.get(state.editingFeedId);
  if (!feed || !confirm(`Unsubscribe from "${feedTitle(feed)}"? Its articles, including starred ones, will be removed.`)) return;
  $('#feed-dialog').close();
  await deleteFeed(feed.id);
  toast(`Unsubscribed from ${feedTitle(feed)}`);
});

function openSettings() {
  $('#set-proxy').value = state.settings.proxy;
  $('#set-refresh').value = String(state.settings.refreshMinutes);
  $('#set-keep').value = String(state.settings.keepPerFeed);
  $('#settings-dialog').showModal();
}

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  state.settings.proxy = $('#set-proxy').value.trim();
  state.settings.refreshMinutes = Number($('#set-refresh').value) || 0;
  state.settings.keepPerFeed = Math.max(20, Number($('#set-keep').value) || DEFAULT_SETTINGS.keepPerFeed);
  await saveSettings();
  scheduleAutoRefresh();
  $('#settings-dialog').close();
  toast('Settings saved');
});

for (const btn of document.querySelectorAll('dialog [data-close]')) {
  btn.addEventListener('click', () => btn.closest('dialog').close());
}

// ---------- OPML ----------

function exportOpml() {
  const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const outlines = [...state.feeds.values()].map((f) => `    <outline type="rss" text="${esc(feedTitle(f))}" title="${esc(feedTitle(f))}" xmlUrl="${esc(f.url)}"${f.siteUrl ? ` htmlUrl="${esc(f.siteUrl)}"` : ''}/>`);
  const opml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head>\n    <title>Feeds subscriptions</title>\n    <dateCreated>${new Date().toUTCString()}</dateCreated>\n  </head>\n  <body>\n${outlines.join('\n')}\n  </body>\n</opml>\n`;
  const url = URL.createObjectURL(new Blob([opml], { type: 'text/x-opml' }));
  const a = h('a', { href: url, download: 'feeds.opml' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importOpml(file) {
  const doc = new DOMParser().parseFromString(await file.text(), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) return toast('That file is not valid OPML');
  const urls = [...doc.querySelectorAll('outline[xmlUrl]')].map((o) => ({
    url: o.getAttribute('xmlUrl'),
    title: o.getAttribute('title') || o.getAttribute('text'),
    siteUrl: o.getAttribute('htmlUrl'),
  }));
  let added = 0;
  for (const entry of urls) {
    let url;
    try { url = normalizeUrl(entry.url); } catch { continue; }
    if (state.feeds.has(url)) continue;
    const feed = { id: url, url, title: entry.title || hostOf(url), siteUrl: entry.siteUrl || '', addedAt: Date.now(), lastFetched: 0, lastError: null };
    state.feeds.set(url, feed);
    await db.put('feeds', feed);
    added += 1;
  }
  $('#settings-dialog').close();
  renderAll();
  toast(added ? `Imported ${added} feed${added === 1 ? '' : 's'}, fetching…` : 'No new feeds found in that file');
  if (added) refreshAll({ quiet: true });
}

$('#opml-export').addEventListener('click', exportOpml);
$('#opml-file').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (file) importOpml(file);
  e.target.value = '';
});

// ---------- settings persistence & auto refresh ----------

async function saveSettings() {
  await db.setMeta('settings', state.settings);
}

let refreshTimer;
function scheduleAutoRefresh() {
  clearInterval(refreshTimer);
  const minutes = state.settings.refreshMinutes;
  if (!minutes) return;
  refreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refreshAll({ quiet: true });
  }, minutes * 60000);
}

async function refreshIfStale() {
  const minutes = state.settings.refreshMinutes;
  if (!minutes) return;
  const last = (await db.getMeta('lastRefresh')) || 0;
  if (Date.now() - last > minutes * 60000) refreshAll({ quiet: true });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshIfStale();
});
window.addEventListener('online', () => { setStatus('Back online'); refreshIfStale(); });
window.addEventListener('offline', () => setStatus('Offline: showing saved articles'));

// ---------- event wiring ----------

document.querySelector('#nav').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-view]');
  if (btn) selectView(btn.dataset.view);
});
document.querySelector('#nav').addEventListener('dblclick', (e) => {
  const view = e.target.closest('[data-view]')?.dataset.view;
  if (view?.startsWith('feed:')) openFeedDialog(view.slice(5));
});
els.articleList.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-id]');
  if (btn) openArticle(btn.dataset.id);
});

$('#add-feed-btn').addEventListener('click', () => openAddDialog());
$('#settings-btn').addEventListener('click', openSettings);
$('#menu-btn').addEventListener('click', openDrawer);
els.scrim.addEventListener('click', closeDrawer);
$('#back-btn').addEventListener('click', backToList);
$('#prev-btn').addEventListener('click', () => step(-1));
$('#next-btn').addEventListener('click', () => step(1));
els.refreshBtn.addEventListener('click', () => refreshAll());
$('#mark-all-btn').addEventListener('click', markAllRead);
els.editFeedBtn.addEventListener('click', () => openFeedDialog(state.view.slice(5)));
els.starBtn.addEventListener('click', () => state.currentId && toggleStar(state.currentId));
els.readBtn.addEventListener('click', () => {
  const a = state.articles.get(state.currentId);
  if (a) setRead([a.id], !a.read);
});
els.shareBtn.addEventListener('click', () => {
  const a = state.articles.get(state.currentId);
  if (a?.link) navigator.share({ title: a.title, url: a.link }).catch(() => {});
});
els.unreadToggle.addEventListener('click', toggleUnreadOnly);

async function toggleUnreadOnly() {
  state.settings.unreadOnly = !state.settings.unreadOnly;
  updateList();
  await saveSettings();
}

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('input, textarea, select, dialog') || document.querySelector('dialog[open]')) return;
  const a = state.articles.get(state.currentId);
  switch (e.key) {
    case 'j': case 'n': step(1); break;
    case 'k': case 'p': step(-1); break;
    case 's': if (a) toggleStar(a.id); break;
    case 'm': if (a) setRead([a.id], !a.read); break;
    case 'o': case 'v': if (a?.link) window.open(a.link, '_blank', 'noopener,noreferrer'); break;
    case 'r': refreshAll(); break;
    case 'a': e.preventDefault(); openAddDialog(); break;
    case 'u': toggleUnreadOnly(); break;
    case 'A': markAllRead(); break;
    case 'Escape': if (isNarrow() && els.app.dataset.pane === 'reader') backToList(); else closeDrawer(); break;
    default: return;
  }
  e.preventDefault();
});

// ---------- install & service worker ----------

let deferredInstall;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  $('#install-btn').hidden = false;
});
$('#install-btn').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  $('#install-btn').hidden = true;
});

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('sw.js');
    let updateRequested = false;
    const offerUpdate = (worker) => toast('A new version is available', {
      action: 'Reload',
      duration: 0,
      onAction: () => { updateRequested = true; worker.postMessage('skipWaiting'); },
    });
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(worker);
      });
    });
    // Only reload for an update the user accepted; the first install also
    // fires controllerchange (via clients.claim) and must not reload.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!updateRequested) return;
      updateRequested = false;
      location.reload();
    });
  } catch (e) {
    console.warn('Service worker registration failed', e);
  }
}

// ---------- startup ----------

function handleShareTarget() {
  const params = new URLSearchParams(location.search);
  const shared = [params.get('url'), params.get('text'), params.get('title')].filter(Boolean).join(' ');
  if (!shared) return;
  history.replaceState(null, '', location.pathname + location.hash);
  const match = shared.match(/https?:\/\/\S+/);
  openAddDialog(match ? match[0] : shared);
}

async function init() {
  const [feeds, articles, settings] = await Promise.all([db.getAll('feeds'), db.getAll('articles'), db.getMeta('settings')]);
  state.settings = { ...DEFAULT_SETTINGS, ...settings };
  for (const f of feeds) state.feeds.set(f.id, f);
  for (const a of articles) state.articles.set(a.id, a);

  const hashView = decodeURIComponent(location.hash.slice(1));
  if (hashView === 'all' || hashView === 'today' || hashView === 'starred' || (hashView.startsWith('feed:') && state.feeds.has(hashView.slice(5)))) {
    state.view = hashView;
  }
  if (!navigator.onLine) setStatus('Offline: showing saved articles');

  renderAll();
  handleShareTarget();
  scheduleAutoRefresh();
  refreshIfStale();
  registerServiceWorker();
}

init().catch((e) => {
  console.error(e);
  toast(`Failed to start: ${e.message}`, { duration: 0 });
});
