// Deterministic timers for scheduler tests: setTimeout/clearTimeout/now plus advance(ms).
export function createManualTimers(start = 1_000_000) {
  let current = start;
  let sequence = 0;
  const pending = new Map();
  const settle = async () => {
    for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve));
  };
  return {
    now: () => current,
    setTimeout(callback, ms) {
      const id = ++sequence;
      pending.set(id, { at: current + Math.max(0, Math.floor(Number(ms) || 0)), callback });
      return { id, unref() { return this; }, ref() { return this; } };
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object') pending.delete(handle.id);
    },
    pendingCount: () => pending.size,
    /** Advances virtual time, firing due timers in order and letting promises settle. */
    async advance(ms) {
      const target = current + ms;
      await settle();
      for (;;) {
        let next = null;
        for (const [id, timer] of pending) {
          if (timer.at <= target && (next === null || timer.at < next[1].at)) next = [id, timer];
        }
        if (!next) break;
        pending.delete(next[0]);
        current = next[1].at;
        next[1].callback();
        await settle();
      }
      current = target;
      await settle();
    },
    settle,
  };
}
