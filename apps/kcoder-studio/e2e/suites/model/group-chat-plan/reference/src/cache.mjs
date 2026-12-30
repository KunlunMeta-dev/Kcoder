// Model-independent positive control; never materialized into a model workspace.
export class TtlCache {
  constructor({ ttlMs = 1000, now = Date.now } = {}) {
    this.ttlMs = ttlMs; this.now = now; this.values = new Map(); this.pending = new Map();
  }
  get(key, loader, { signal } = {}) {
    const aborted = () => new DOMException('Caller aborted', 'AbortError');
    if (signal?.aborted) return Promise.reject(aborted());
    const cached = this.values.get(key);
    if (cached && this.now() < cached.expiresAt) return Promise.resolve(cached.value);
    let flight = this.pending.get(key);
    if (!flight) {
      flight = { controller: new AbortController(), waiting: new Set() };
      this.pending.set(key, flight);
      const current = flight;
      Promise.resolve().then(() => loader(current.controller.signal)).then(value => {
        if (this.pending.get(key) === current) {
          this.pending.delete(key);
          if (!current.controller.signal.aborted) this.values.set(key, { value, expiresAt: this.now() + this.ttlMs });
        }
        for (const waiter of [...current.waiting]) waiter.finish(null, value);
      }, error => {
        if (this.pending.get(key) === current) this.pending.delete(key);
        for (const waiter of [...current.waiting]) waiter.finish(error);
      });
    }
    const current = flight;
    return new Promise((resolve, reject) => {
      const waiter = { finish: (error, value) => {
        if (!current.waiting.delete(waiter)) return;
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value);
      } };
      const onAbort = () => {
        waiter.finish(aborted());
        if (current.waiting.size === 0) {
          current.controller.abort();
          if (this.pending.get(key) === current) this.pending.delete(key);
        }
      };
      current.waiting.add(waiter); signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
  invalidate(key) { this.values.delete(key); this.pending.delete(key); }
}
