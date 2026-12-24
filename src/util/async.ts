/** Run fn over items with at most `limit` concurrent invocations; preserves input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let stopped = false;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (!stopped) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        // Stop scheduling new work; Promise.all below still surfaces this error.
        stopped = true;
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return results;
}
