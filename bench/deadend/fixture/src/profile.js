import { fetchProfile } from './api.js';
import { cached } from './cache.js';
import { currentUser } from './session.js';

let loading = null;

export function getProfile() {
  if (!loading) loading = cached(`profile:${currentUser()}`, () => fetchProfile(currentUser()));
  return loading;
}
