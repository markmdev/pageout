const READS_AT_ONCE = 2;

export type Answer<T> = { ok: true; value: T } | { ok: false; failure: unknown };

// WHY: responses can land out of order. Each one is used unless a read asked later was already used, so a slow answer still counts and an old one never replaces a newer one.
export function orderedReads<T>(ask: () => Promise<T>, use: (answer: Answer<T>, askedAt: number) => void): { read(): Promise<void>; poll(): void } {
  let asked = 0;
  let used = 0;
  let waiting = 0;
  const read = async () => {
    const turn = ++asked;
    const askedAt = Date.now();
    waiting++;
    const answer = await ask().then(
      (value): Answer<T> => ({ ok: true, value }),
      (failure: unknown): Answer<T> => ({ ok: false, failure }),
    );
    waiting--;
    if (turn < used) return;
    used = turn;
    use(answer, askedAt);
  };
  return {
    read,
    poll() {
      if (waiting < READS_AT_ONCE) void read();
    },
  };
}
