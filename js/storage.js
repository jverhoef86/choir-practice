// Song library in IndexedDB (files are stored as Blobs, so nothing leaves your computer).
const DB = 'choir-practice', STORE = 'songs';
let dbp = null;

function db() {
  return (dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
  });
}

export const listSongs = () => tx('readonly', s => s.getAll());
export const getSong = id => tx('readonly', s => s.get(id));
export const putSong = rec => tx('readwrite', s => s.put(rec));
export const deleteSong = id => tx('readwrite', s => s.delete(id));
