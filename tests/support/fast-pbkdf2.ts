/**
 * 給會連續輸錯密碼的鎖定測試用：import 這個檔，正式的 10 萬次 PBKDF2 就只算 1 次。
 *
 * 換的是這個測試檔的 `crypto.subtle.deriveBits`，src/ 沒有任何開關，正式環境的次數無從設定或降低。
 * 雜湊字串仍標示 100000；不是 10 萬次的運算照原樣執行。
 * 不可放進 vitest 的 setupFiles：password-module.test.ts 要用真的次數守住正式值（放了它會轉紅）。
 *
 * 直接指定而不用 vi.spyOn：測試檔的 vi.restoreAllMocks() 會把 spy 還原。
 */
const PRODUCTION_ITERATIONS = 100_000;
const deriveBits = crypto.subtle.deriveBits.bind(crypto.subtle);

crypto.subtle.deriveBits = ((algorithm: Parameters<typeof deriveBits>[0], key: Parameters<typeof deriveBits>[1], length: number) => {
  const isProduction = typeof algorithm === 'object' && 'iterations' in algorithm && algorithm.iterations === PRODUCTION_ITERATIONS;
  return deriveBits(isProduction ? { ...algorithm, iterations: 1 } : algorithm, key, length);
}) as typeof crypto.subtle.deriveBits;
