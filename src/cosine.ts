export function cosine(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return 0;
  let dot = 0,
    left = 0,
    right = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    left += x * x;
    right += y * y;
  }
  const score = dot / Math.sqrt(left * right);
  return Number.isFinite(score) ? score : 0;
}
