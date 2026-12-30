/** Just enough of IndexedDB for pipeline/store.ts: keyPath stores, one index, async requests. */
type Row = Record<string, unknown>;

function request<T>(value: T): IDBRequest<T> {
  const req = { result: value, error: null, onsuccess: null as null | (() => void), onerror: null };
  queueMicrotask(() => req.onsuccess?.());
  return req as unknown as IDBRequest<T>;
}

export function fakeIndexedDB() {
  const stores = new Map<string, { keyPath: string; rows: Map<unknown, Row> }>();
  const objectStore = (name: string) => {
    const s = stores.get(name)!;
    const all = (): Row[] => structuredClone([...s.rows.values()]);
    return {
      put: (v: Row) => (s.rows.set(v[s.keyPath], structuredClone(v)), request(v[s.keyPath])),
      get: (k: unknown) => request(structuredClone(s.rows.get(k))),
      getAll: () => request(all()),
      delete: (k: unknown) => (s.rows.delete(k), request(undefined)),
      clear: () => (s.rows.clear(), request(undefined)),
      index: (field: string) => ({ getAll: (v: unknown) => request(all().filter((r) => r[field === 'target' ? 'targetKey' : field] === v)) }),
    };
  };
  const db = {
    createObjectStore: (name: string, o: { keyPath: string }) => (stores.set(name, { keyPath: o.keyPath, rows: new Map() }), { createIndex: () => undefined }),
    transaction: () => ({ objectStore }),
    close: () => undefined,
  };
  let created = false;
  return {
    open() {
      const req = { result: db, error: null, onsuccess: null as null | (() => void), onerror: null, onupgradeneeded: null as null | (() => void) };
      queueMicrotask(() => {
        if (!created) (created = true), req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    rows: (name: string): Row[] => [...(stores.get(name)?.rows.values() ?? [])],
  };
}
