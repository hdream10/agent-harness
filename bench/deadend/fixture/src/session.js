import { clearCache } from './cache.js';
import { storage } from './storage.js';

let state = { userId: null, token: null };

export function login(userId) {
  clearCache();
  state = { userId, token: `t-${userId}` };
  storage.set('lastUser', userId);
}

export function logout() {
  clearCache();
  state = { userId: null, token: null };
  storage.remove('lastUser');
}

export function expireToken() {
  clearCache();
  state = { ...state, token: null };
}

export const currentUser = () => state.userId;
