// Parses RSS 2.0, RSS 1.0 (RDF), Atom and JSON Feed into one shape:
// { title, siteUrl, description, items: [{ guid, title, link, author, published, content, summary, enclosure }] }

const ATOM_NS = 'http://www.w3.org/2005/Atom';

export class NotAFeedError extends Error {}

// ---------- helpers ----------

const elements = (parent, name) =>
  parent ? [...parent.children].filter((el) => el.localName === name) : [];
const first = (parent, ...names) => {
  for (const name of names) {
    const el = elements(parent, name)[0];
    if (el) return el;
  }
  return null;
};
const text = (el) => (el ? el.textContent.trim() : '');

const htmlParser = new DOMParser();

/**
 * Rename inline event-handler attributes inside tags before parsing. They could
 * never run (the page CSP blocks them and the sanitizer strips them), but the
 * browser still logs a CSP violation for each one it parses.
 */
export function defuseHandlers(html) {
  return html.replace(/<[a-z][^>]*>/gi, (tag) => tag.replace(/(\s)(on[a-z]+\s*=)/gi, '$1x-$2'));
}

/** Plain text from an HTML string (inert: no scripts run, no images load). */
export function htmlToText(html) {
  if (!html) return '';
  const doc = htmlParser.parseFromString(defuseHandlers(html), 'text/html');
  for (const el of doc.querySelectorAll('script, style, noscript, template')) el.remove();
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
}

/** Decode HTML entities (e.g. double-escaped titles) without stripping literal tags. */
function decodeEntities(str) {
  if (!str || !str.includes('&')) return str;
  return htmlToText(str.replace(/</g, '&lt;'));
}

function resolveUrl(url, base) {
  if (!url) return '';
  try { return new URL(url.trim(), base).href; } catch { return ''; }
}

function parseDate(str) {
  if (!str) return null;
  let t = Date.parse(str);
  if (Number.isNaN(t)) {
    // Some feeds use non-standard zone names, e.g. "Mon, 02 Jan 2026 10:00:00 PST" usually works,
    // but "... +0000 (UTC)" or trailing junk does not.
    t = Date.parse(str.replace(/\s*\(.*\)\s*$/, '').replace(/\s+[A-Z]{2,5}$/, ' GMT'));
  }
  return Number.isNaN(t) ? null : t;
}

const summarize = (html) => htmlToText(html).slice(0, 280);

// ---------- entry points ----------

/** Turn raw response text into XML Document, tolerating common feed malformations. */
function parseXml(source) {
  const xmlParser = new DOMParser();
  const cleaned = defuseHandlers(source.replace(/^\uFEFF/, '').trimStart());
  let doc = xmlParser.parseFromString(cleaned, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) {
    // Most common breakage: bare "&" or HTML-only entities such as &nbsp;.
    // CDATA sections are left alone: "&" is legal there.
    const repaired = cleaned.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/).map((part, i) => (i % 2
      ? part
      : part.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;'))).join('');
    doc = xmlParser.parseFromString(repaired, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return null;
  }
  return doc;
}

export function parseFeed(source, feedUrl) {
  const trimmed = source.trimStart();
  if (trimmed.startsWith('{')) return parseJsonFeed(trimmed, feedUrl);

  const doc = parseXml(source);
  if (!doc) throw new NotAFeedError('Not a valid feed (XML could not be parsed)');
  const root = doc.documentElement;
  switch (root.localName) {
    case 'rss': return parseRss(first(root, 'channel'), feedUrl, false);
    case 'RDF': return parseRss(first(root, 'channel'), feedUrl, true, root);
    case 'feed': return parseAtom(root, feedUrl);
    default: throw new NotAFeedError('Not an RSS or Atom feed');
  }
}

/** Find <link rel="alternate"> feed URLs in an HTML page. */
export function discoverFeedLinks(html, pageUrl) {
  const doc = htmlParser.parseFromString(html, 'text/html');
  const types = /^(application\/(rss|atom|rdf|feed)\+(xml|json)|application\/xml|text\/xml)$/i;
  return [...doc.querySelectorAll('link[rel~="alternate" i][href]')]
    .filter((link) => types.test((link.getAttribute('type') || '').trim()))
    .map((link) => resolveUrl(link.getAttribute('href'), pageUrl))
    .filter(Boolean);
}

// ---------- RSS ----------

function rssLink(parent) {
  // Skip <atom:link rel="self"> which shares the local name "link".
  const link = elements(parent, 'link').find((el) => el.namespaceURI !== ATOM_NS && text(el));
  return text(link);
}

function parseRss(channel, feedUrl, isRdf, rdfRoot) {
  if (!channel) throw new NotAFeedError('RSS feed has no channel');
  const siteUrl = resolveUrl(rssLink(channel), feedUrl);
  const itemEls = isRdf ? elements(rdfRoot, 'item') : elements(channel, 'item');

  const items = itemEls.map((item) => {
    const link = resolveUrl(rssLink(item), siteUrl || feedUrl);
    const content = text(first(item, 'encoded')) || text(first(item, 'description'));
    const enclosureEl = first(item, 'enclosure');
    const media = elements(item, 'content').find((el) => el.namespaceURI !== 'http://purl.org/rss/1.0/modules/content/' && el.getAttribute('url'));
    const encUrl = enclosureEl?.getAttribute('url') || media?.getAttribute('url');
    const encType = enclosureEl?.getAttribute('type') || media?.getAttribute('type') || '';
    return {
      guid: text(first(item, 'guid')) || item.getAttributeNS('http://www.w3.org/1999/02/22-rdf-syntax-ns#', 'about') || link,
      title: decodeEntities(text(first(item, 'title'))),
      link,
      author: decodeEntities(text(first(item, 'creator', 'author'))),
      published: parseDate(text(first(item, 'pubDate', 'date', 'published', 'updated'))),
      content,
      summary: summarize(content),
      enclosure: encUrl ? { url: resolveUrl(encUrl, link || feedUrl), type: encType } : null,
    };
  });

  return {
    title: decodeEntities(text(first(channel, 'title'))) || hostOf(siteUrl || feedUrl),
    siteUrl,
    description: htmlToText(text(first(channel, 'description'))),
    items,
  };
}

// ---------- Atom ----------

function atomText(el) {
  if (!el) return '';
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  if (type === 'xhtml') {
    const div = first(el, 'div') || el;
    const serializer = new XMLSerializer();
    return [...div.childNodes].map((n) => serializer.serializeToString(n)).join('');
  }
  return el.textContent.trim();
}

function atomContentHtml(el) {
  if (!el) return '';
  const type = (el.getAttribute('type') || 'text').toLowerCase();
  const value = atomText(el);
  if (type === 'text') return value.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p)}</p>`).join('');
  return value;
}

function atomLink(parent, base, rel = 'alternate') {
  const link = elements(parent, 'link').find((el) => (el.getAttribute('rel') || 'alternate') === rel);
  return link ? resolveUrl(link.getAttribute('href'), base) : '';
}

function parseAtom(feed, feedUrl) {
  const base = resolveUrl(feed.getAttribute('xml:base') || '', feedUrl) || feedUrl;
  const siteUrl = atomLink(feed, base);
  const items = elements(feed, 'entry').map((entry) => {
    const entryBase = resolveUrl(entry.getAttribute('xml:base') || '', base) || base;
    const link = atomLink(entry, entryBase) || resolveUrl(text(first(entry, 'id')).startsWith('http') ? text(first(entry, 'id')) : '', entryBase);
    const content = atomContentHtml(first(entry, 'content')) || atomContentHtml(first(entry, 'summary'));
    const titleEl = first(entry, 'title');
    const title = titleEl && /html/i.test(titleEl.getAttribute('type') || '') ? htmlToText(atomText(titleEl)) : text(titleEl);
    const enclosure = elements(entry, 'link').find((el) => el.getAttribute('rel') === 'enclosure');
    return {
      guid: text(first(entry, 'id')) || link,
      title,
      link,
      author: text(first(first(entry, 'author'), 'name')) || text(first(first(feed, 'author'), 'name')),
      published: parseDate(text(first(entry, 'published', 'updated', 'issued', 'modified'))),
      content,
      summary: summarize(content),
      enclosure: enclosure ? { url: resolveUrl(enclosure.getAttribute('href'), entryBase), type: enclosure.getAttribute('type') || '' } : null,
    };
  });
  const titleEl = first(feed, 'title');
  return {
    title: (titleEl && htmlToText(atomText(titleEl))) || hostOf(siteUrl || feedUrl),
    siteUrl,
    description: htmlToText(atomText(first(feed, 'subtitle'))),
    items,
  };
}

// ---------- JSON Feed ----------

function parseJsonFeed(source, feedUrl) {
  let json;
  try { json = JSON.parse(source); } catch { throw new NotAFeedError('Not a valid feed'); }
  if (!json || !/jsonfeed\.org/.test(json.version || '') || !Array.isArray(json.items)) {
    throw new NotAFeedError('Not a JSON Feed');
  }
  const siteUrl = resolveUrl(json.home_page_url, feedUrl);
  return {
    title: json.title || hostOf(siteUrl || feedUrl),
    siteUrl,
    description: json.description || '',
    items: json.items.map((item) => {
      const content = item.content_html || (item.content_text ? `<p>${escapeHtml(item.content_text)}</p>` : '') || item.summary || '';
      const attachment = Array.isArray(item.attachments) ? item.attachments[0] : null;
      const link = resolveUrl(item.url || item.external_url, feedUrl);
      return {
        guid: String(item.id ?? link),
        title: item.title || '',
        link,
        author: item.authors?.[0]?.name || item.author?.name || '',
        published: parseDate(item.date_published || item.date_modified),
        content,
        summary: item.summary || summarize(content),
        enclosure: attachment?.url ? { url: resolveUrl(attachment.url, feedUrl), type: attachment.mime_type || '' } : null,
      };
    }),
  };
}

// ---------- misc ----------

export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}
