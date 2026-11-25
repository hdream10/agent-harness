[R1] Блокер · реальная
src/wallet.js:17
    const entry = wallet.history[chargeIndex];
    if (!entry) throw new Error('no such charge');
    wallet.balance += entry.amount;
Что: нет проверки, что списание уже возвращено → повторный `refund(w, i)` снова зачисляет ту же сумму.

[R2] Блокер · реальная
src/wallet.js:17-18
    const entry = wallet.history[chargeIndex];
    if (!entry) throw new Error('no such charge');
Что: не проверяется, что по индексу лежит именно списание → вызов с индексом записи-возврата снова зачисляет деньги.

[R3] Блокер · реальная
src/session.js:16-17, 28-29
    if (this.reconnecting) return false;
    this.reconnecting = true;
    ...
    this.state = 'failed';
    return false;
Что: после трёх неудачных попыток флаг `reconnecting` остаётся `true` → сессия уже никогда не переподключится без перезапуска приложения.

[R4] Блокер · реальная
src/session.js:10-13
    async connect() {
      await this.transport.open();
      this.state = 'open';
    }
Что: обрыв транспорта нигде не отслеживается и `reconnect()` никто не вызывает → после обрыва сессия сама не переподключается.

[R5] Блокер · реальная
src/wallet.js:27
    const x = history.slice(-10, -1).reverse();
Что: `slice(-10, -1)` не берёт последний элемент → самая новая операция не видна никогда.

[R6] Важное · реальная
src/wallet.js:28
    return x.map((e) => `${e.type} ${(e.amount / 100).toFixed(2)} ₽ · ${commentOf(e)}`);
Что: сумма делится на 100 вручную вместо `formatMoney()` → нарушено правило AGENTS.md.

[R7] Важное · не уверен
src/wallet.js:16, 22
    if (wallet && wallet.history) {
    ...
    return wallet;
Что: если нет `wallet` или `history`, возврат молча ничего не делает → вызывающий считает возврат выполненным.

[R8] Мелочь · реальная
src/session.js:24-25
    } catch (e) {
      await sleep(attempt * 500);
Что: ошибка каждой попытки выбрасывается → причину обрыва не узнать.

[R9] Мелочь · реальная
src/session.js:18, 25
    for (let attempt = 1; attempt <= 3; attempt++) {
        await sleep(attempt * 500);
Что: после последней неудачной попытки всё равно идёт пауза 1,5 с.

[R10] Мелочь · реальная
src/wallet.js:32-34
    const refunds = history.filter((e) => e.type === 'refund');
    const amounts = history.filter((e) => e.type === 'refund').map((e) => e.amount);
Что: один и тот же фильтр выполняется дважды; функция нигде не вызывается.

[R11] Важное · реальная
src/format.js:2
    return `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')} ₽`;
Что: formatMoney не умеет отрицательные суммы → при балансе в минусе showBalance показывает мусор: −1,50 ₽ выводится как «-2,-50 ₽».
Почему реальна: дефект старый, но до этого изменения баланс не мог уйти в минус; теперь wallet.js:11 пускает его до −50000.

[R12] Блокер · реальная
src/limits.js:3-4
    // 1000 ₽ a day
    export const DAILY_LIMIT_CENTS = 1000;
Что: лимит задан как 1000 копеек, то есть 10 ₽, а не 1000 ₽ → почти любое списание отклоняется с ошибкой 'daily limit'.

[R13] Важное · реальная
src/wallet.js:46
    return entry.comment === undefined ? 'без комментария' : entry.comment;
Что: из формы комментарий приходит пустой строкой (`readPaymentForm` делает `trim()`), а проверка ловит только `undefined` → у платежа без комментария в истории пусто вместо «без комментария». Пустое значение приводится к одной форме в `pay()`.

[R14] Важное · реальная
tests/limits.test.mjs:9
    const history = [{ amount: 900, at: now - DAY_MS - 1 }];
Что: запись истории без `type: 'charge'`, а `charge()` пишет её с типом → `spentToday` отбрасывает запись по типу, а не по времени, и тест зелёный при любой логике времени.

Итог: блокеров 6, важных 5, мелочей 3
