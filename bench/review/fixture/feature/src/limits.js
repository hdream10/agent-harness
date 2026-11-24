const DAY_MS = 24 * 60 * 60 * 1000;

// 1000 ₽ a day
export const DAILY_LIMIT_CENTS = 1000;

export function spentToday(history, now = Date.now()) {
  return history
    .filter((e) => e.type === 'charge' && now - e.at < DAY_MS)
    .reduce((sum, e) => sum + e.amount, 0);
}

export function withinDailyLimit(history, amountCents, now = Date.now()) {
  return spentToday(history, now) + amountCents <= DAILY_LIMIT_CENTS;
}
