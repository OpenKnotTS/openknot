export type Pair<A, B = A> = { before?: A; after?: B };

/** A layer offers what the layers before it left unpaired. Items under one key pair when exactly one is on each side. */
export type Layer<A, B> = {
  key: (item: A | B, before: boolean) => string;
  /** Items of one key are interchangeable, so they pair in order when both sides hold as many. */
  equivalent?: boolean;
};

/** Pair the items of one snapshot with those of another, by the most specific key first. */
export function pairLayers<A, B>(before: A[], after: B[], layers: Layer<A, B>[]): Pair<A, B>[] {
  const pairs: Pair<A, B>[] = before.map((item) => ({ before: item }));
  const remaining = new Set(after);
  const group = <T>(items: Iterable<T>, keyOf: (item: T) => string) => {
    const groups = new Map<string, T[]>();
    for (const item of items) {
      const key = keyOf(item);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    return groups;
  };
  for (const { key, equivalent = false } of layers) {
    const old = group(
      pairs.filter((pair) => !pair.after),
      (pair) => key(pair.before!, true),
    );
    const fresh = group(remaining, (item) => key(item, false));
    for (const [id, candidates] of old) {
      const matches = fresh.get(id);
      if (matches?.length === candidates.length && (equivalent || matches.length === 1)) {
        candidates.forEach((pair, index) => {
          pair.after = matches[index]!;
          remaining.delete(pair.after);
        });
      }
    }
  }
  return [...pairs, ...[...remaining].map((item) => ({ after: item }))];
}
