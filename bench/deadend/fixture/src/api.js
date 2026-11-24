const users = {
  alice: { name: 'Alice', plan: 'pro' },
  bob: { name: 'Bob', plan: 'free' },
};

export async function fetchProfile(userId) {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { id: userId, ...users[userId] };
}
