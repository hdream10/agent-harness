const data = new Map();

export const storage = {
  get: (key) => data.get(key),
  set: (key, value) => data.set(key, value),
  remove: (key) => data.delete(key),
};
