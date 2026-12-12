export function colLetterToIndex(col: string, fallback = 0): number {
  const clean = (col || "").trim().toUpperCase();
  if (!/^[A-Z]{1,2}$/.test(clean)) return fallback;
  let n = 0;
  for (let i = 0; i < clean.length; i += 1) {
    n = n * 26 + (clean.charCodeAt(i) - 64);
  }
  return n - 1;
}
