// IndexedDB: tracks (hlavičky trás), points (GPS body), pins (vlastné body)
const DB_NAME = 'stopa-db';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('tracks', { keyPath: 'id', autoIncrement: true });
      d.createObjectStore('points', { keyPath: 'id', autoIncrement: true }).createIndex('trackId', 'trackId');
      d.createObjectStore('pins', { keyPath: 'id', autoIncrement: true }).createIndex('trackId', 'trackId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const wrap = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function store(name, mode = 'readonly') {
  const d = await open();
  return d.transaction(name, mode).objectStore(name);
}

export async function createTrack(track) { return wrap((await store('tracks', 'readwrite')).add(track)); }
export async function updateTrack(track) { return wrap((await store('tracks', 'readwrite')).put(track)); }
export async function getTrack(id) { return wrap((await store('tracks')).get(id)); }
export async function addPoint(point) { return wrap((await store('points', 'readwrite')).add(point)); }
export async function addPin(pin) { return wrap((await store('pins', 'readwrite')).add(pin)); }

export async function listTracks() {
  const all = await wrap((await store('tracks')).getAll());
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function getActiveTrack() {
  return (await listTracks()).find((t) => t.active) || null;
}

export async function getByTrack(storeName, trackId) {
  return wrap((await store(storeName)).index('trackId').getAll(trackId));
}

export async function deleteTrack(id) {
  const d = await open();
  const tx = d.transaction(['tracks', 'points', 'pins'], 'readwrite');
  tx.objectStore('tracks').delete(id);
  for (const name of ['points', 'pins']) {
    const req = tx.objectStore(name).index('trackId').openCursor(IDBKeyRange.only(id));
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
