export class TtlCache {
  constructor({ ttlMs = 1000, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.values = new Map();
  }

  async get(key, loader, { signal } = {}) {
    const cached = this.values.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.value;
    const value = await loader(signal);
    this.values.set(key, { value, expiresAt: this.now() + this.ttlMs });
    return value;
  }

  invalidate(key) {
    this.values.delete(key);
  }
}
