/** Keep score order, reserving one slot per explicitly requested source
 * before spending the remaining budget on additional passages. */
export function packRanked<T>(
  ranked: readonly T[],
  sourceOf: (item: T) => string,
  requested: ReadonlySet<string> | undefined,
  limit: number,
  perSource: number,
) {
  const counts = new Map<string, number>();
  const first: T[] = [];
  const remaining: T[] = [];
  for (const item of ranked) {
    const source = sourceOf(item);
    const count = counts.get(source) ?? 0;
    if (count >= perSource) continue;
    counts.set(source, count + 1);
    if (!count && requested?.has(source)) first.push(item);
    else remaining.push(item);
  }
  return [...first, ...remaining].slice(0, limit);
}
