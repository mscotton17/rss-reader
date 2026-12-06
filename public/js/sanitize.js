// Allowlist-based HTML sanitizer for untrusted feed content.
// Parses into an inert document (DOMParser), keeps only safe elements and
// attributes, resolves relative URLs, and returns a DocumentFragment
// adopted into the live document.

import { defuseHandlers } from './parser.js';

const ALLOWED_TAGS = new Set((
  'a abbr address article aside audio b bdi bdo blockquote br caption cite code col colgroup dd del ' +
  'details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main ' +
  'mark ol p picture pre q rp rt ruby s samp section small source span strong sub summary sup table ' +
  'tbody td tfoot th thead time tr track u ul var video wbr'
).split(' '));

// Removed together with everything inside them.
const DROP_TAGS = new Set((
  'script style iframe frame frameset object embed applet form input button select textarea option ' +
  'noscript template svg math canvas link meta base title head dialog portal'
).split(' '));

const GLOBAL_ATTRS = ['title', 'lang', 'dir', 'alt'];
const TAG_ATTRS = {
  a: ['href'],
  img: ['src', 'srcset', 'sizes', 'width', 'height'],
  source: ['src', 'srcset', 'sizes', 'type', 'media'],
  audio: ['src', 'controls', 'loop', 'preload'],
  video: ['src', 'controls', 'loop', 'preload', 'poster', 'width', 'height', 'playsinline'],
  track: ['src', 'kind', 'srclang', 'label', 'default'],
  td: ['colspan', 'rowspan', 'headers'],
  th: ['colspan', 'rowspan', 'headers', 'scope'],
  col: ['span'],
  colgroup: ['span'],
  ol: ['start', 'reversed', 'type'],
  li: ['value'],
  time: ['datetime'],
  blockquote: ['cite'],
  q: ['cite'],
  del: ['cite', 'datetime'],
  ins: ['cite', 'datetime'],
  details: ['open'],
};
const URL_ATTRS = new Set(['href', 'src', 'poster', 'cite']);

function safeUrl(value, base, { allowMailto = false, allowDataImage = false } = {}) {
  const v = value.trim();
  if (allowDataImage && /^data:image\/(png|gif|jpe?g|webp|avif);/i.test(v)) return v;
  try {
    const url = new URL(v, base);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    if (allowMailto && url.protocol === 'mailto:') return url.href;
  } catch { /* fall through */ }
  return null;
}

function safeSrcset(value, base) {
  return value.split(',').map((candidate) => {
    const [url, descriptor] = candidate.trim().split(/\s+/, 2);
    const safe = url && safeUrl(url, base);
    return safe ? (descriptor ? `${safe} ${descriptor}` : safe) : null;
  }).filter(Boolean).join(', ');
}

function cleanElement(el, base) {
  const tag = el.localName;
  // Lazy-loading scripts often leave the real image in data-src.
  if (tag === 'img' && !el.getAttribute('src')) {
    const lazy = el.getAttribute('data-src') || el.getAttribute('data-lazy-src') || el.getAttribute('data-original');
    if (lazy) el.setAttribute('src', lazy);
  }

  const allowed = new Set([...GLOBAL_ATTRS, ...(TAG_ATTRS[tag] || [])]);
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    if (!allowed.has(name)) { el.removeAttribute(attr.name); continue; }
    if (URL_ATTRS.has(name)) {
      const safe = safeUrl(attr.value, base, { allowMailto: name === 'href', allowDataImage: tag === 'img' && name === 'src' });
      if (safe) el.setAttribute(name, safe); else el.removeAttribute(attr.name);
    } else if (name === 'srcset') {
      const safe = safeSrcset(attr.value, base);
      if (safe) el.setAttribute(name, safe); else el.removeAttribute(attr.name);
    }
  }

  if (tag === 'a' && el.hasAttribute('href')) {
    el.setAttribute('target', '_blank');
    el.setAttribute('rel', 'noopener noreferrer');
  }
  if (tag === 'img') {
    el.setAttribute('loading', 'lazy');
    el.setAttribute('decoding', 'async');
    el.setAttribute('referrerpolicy', 'no-referrer');
  }
  if (tag === 'audio' || tag === 'video') {
    el.setAttribute('controls', '');
    el.setAttribute('preload', 'none');
  }
}

function walk(node, base, doc) {
  for (const child of [...node.childNodes]) {
    if (child.nodeType === Node.COMMENT_NODE || child.nodeType === Node.PROCESSING_INSTRUCTION_NODE) {
      child.remove();
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = child.localName;

    if (tag === 'iframe') {
      // Keep embeds (e.g. videos) reachable as a plain link.
      const src = safeUrl(child.getAttribute('src') || '', base);
      if (src) {
        const p = doc.createElement('p');
        const a = doc.createElement('a');
        a.href = src;
        a.textContent = `Embedded content: ${new URL(src).hostname}`;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        p.className = 'embed-link';
        p.append(a);
        child.replaceWith(p);
      } else child.remove();
      continue;
    }
    if (DROP_TAGS.has(tag)) { child.remove(); continue; }

    walk(child, base, doc);

    if (ALLOWED_TAGS.has(tag)) cleanElement(child, base);
    else child.replaceWith(...child.childNodes); // unknown element: keep its content
  }
}

/** Sanitize untrusted HTML, returning a DocumentFragment safe to insert. */
export function sanitizeHtml(html, baseUrl) {
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${defuseHandlers(html || '')}`, 'text/html');
  walk(doc.body, baseUrl || undefined, doc);
  const fragment = document.createDocumentFragment();
  for (const node of [...doc.body.childNodes]) fragment.append(document.adoptNode(node));
  return fragment;
}
