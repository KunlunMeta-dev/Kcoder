import { TtlCache } from './cache.mjs';
export const catalogKey = (tenant, sku) => JSON.stringify([tenant, sku]);
export function createCatalog(fetchProduct, options) {
  const cache = new TtlCache(options);
  return {
    getProduct(tenant, sku, { signal } = {}) {
      return cache.get(catalogKey(tenant, sku), internalSignal => fetchProduct(tenant, sku, { signal: internalSignal }), { signal });
    },
    productChanged(tenant, sku) { cache.invalidate(catalogKey(tenant, sku)); },
  };
}
