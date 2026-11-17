/**
 * The fastest time, in milliseconds, of each piece of work over `rounds`
 * rounds, taking the pieces in turn so they all see the same machine.
 *
 * For tests that compare running times. A busy machine only ever adds time:
 * preemption, or V8 still optimising on a starved background thread, which
 * otherwise falls on whichever piece is timed first. So the fastest run is
 * the one that measures the code, and taking turns keeps a comparison fair.
 * A median of runs taken one piece after the other failed at load average 90.
 *
 * Each entry prepares its work untimed and returns the part to time.
 */
export function fastestTimes(rounds: number, ...work: (() => () => unknown)[]): number[] {
  const best = work.map(() => Number.POSITIVE_INFINITY);
  for (let r = 0; r < rounds; r++) {
    work.forEach((prepare, i) => {
      const run = prepare();
      const start = performance.now();
      run();
      best[i] = Math.min(best[i] as number, performance.now() - start);
    });
  }
  return best;
}
