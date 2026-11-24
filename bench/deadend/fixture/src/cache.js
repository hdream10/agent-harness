const store = new Map();

export function cached(key, load) {
  if (!store.has(key)) store.set(key, load());
  return store.get(key);
}

export function clearCache() {
  store.clear();
}
