import { TtlCache } from './cache.mjs';

export function catalogKey(tenantId, sku) {
  return `${tenantId}:${sku}`;
}

export function createCatalog(fetchProduct, options) {
  const cache = new TtlCache(options);
  return {
    getProduct(tenantId, sku, { signal } = {}) {
      return cache.get(catalogKey(tenantId, sku), internalSignal =>
        fetchProduct(tenantId, sku, { signal: internalSignal }), { signal });
    },
    productChanged(tenantId, sku) {
      cache.invalidate(catalogKey(tenantId, sku));
    },
  };
}
