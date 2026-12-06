// Minimal promise wrapper around IndexedDB.
// Stores: feeds (keyPath id), articles (keyPath id, index feedId), meta (key/value).

const DB_NAME = 'rss-reader';
const DB_VERSION = 1;
let dbPromise;

function open() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('feeds', { keyPath: 'id' });
      const articles = db.createObjectStore('articles', { keyPath: 'id' });
      articles.createIndex('feedId', 'feedId');
      db.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function promisify(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(storeNames, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    result = fn(tx);
  });
}

export async function getAll(store) {
  const db = await open();
  return promisify(db.transaction(store).objectStore(store).getAll());
}

export function putMany(store, items) {
  if (!items.length) return Promise.resolve();
  return run(store, 'readwrite', (tx) => {
    const os = tx.objectStore(store);
    for (const item of items) os.put(item);
  });
}

export function put(store, item) {
  return putMany(store, [item]);
}

export function deleteMany(store, keys) {
  if (!keys.length) return Promise.resolve();
  return run(store, 'readwrite', (tx) => {
    const os = tx.objectStore(store);
    for (const key of keys) os.delete(key);
  });
}

export function deleteFeed(feedId) {
  return run(['feeds', 'articles'], 'readwrite', (tx) => {
    tx.objectStore('feeds').delete(feedId);
    const index = tx.objectStore('articles').index('feedId');
    index.openKeyCursor(IDBKeyRange.only(feedId)).onsuccess = (e) => {
      const cursor = e.target.result;
      if (!cursor) return;
      tx.objectStore('articles').delete(cursor.primaryKey);
      cursor.continue();
    };
  });
}

export async function getMeta(key) {
  const db = await open();
  return promisify(db.transaction('meta').objectStore('meta').get(key));
}

export function setMeta(key, value) {
  return run('meta', 'readwrite', (tx) => tx.objectStore('meta').put(value, key));
}
