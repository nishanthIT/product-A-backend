// Public-to-account catalogue fields. Import provenance and supplier operations
// remain in the database and company administration paths.
const productFields = ['id', 'title', 'caseSize', 'packetSize', 'barcode', 'img', 'retailSize', 'caseBarcode', 'rrp', 'category', 'barcodeMatchType'];
const packagingFields = ['id', 'productId', 'caseBarcode', 'caseGtin', 'unitsPerCase', 'packageSize'];
export const catalogueProductSelect = Object.fromEntries(productFields.filter(key => key !== 'barcodeMatchType').map(key => [key, true]));
export const catalogueIdentitySelect = Object.fromEntries(Object.entries(catalogueProductSelect).filter(([key]) => key !== 'rrp'));
export const cataloguePackagingSelect = Object.fromEntries(packagingFields.map(key => [key, true]));
const pick = (row, fields) => Object.fromEntries(fields.filter(key => row?.[key] !== undefined).map(key => [key, row[key]]));
export function presentCatalogueProduct(product) {
  return {
    ...pick(product, productFields),
    ...(product.packagingConfigurations && { packagingConfigurations: product.packagingConfigurations.map(row => pick(row, packagingFields)) }),
    ...(product.matchedPackaging !== undefined && { matchedPackaging: product.matchedPackaging ? pick(product.matchedPackaging, packagingFields) : null }),
  };
}

export function catalogProjection(value = 'full') {
  if (value !== 'identity' && value !== 'full') throw Object.assign(new Error('projection must be identity or full'), { status: 400, statusCode: 400 });
  return value;
}

export function presentCatalogueIdentity(product, { canonical = false } = {}) {
  const result = presentCatalogueProduct(product);
  delete result.rrp;
  if (canonical) { delete result.matchedPackaging; delete result.barcodeMatchType; }
  return result;
}

export function boundedPage(raw, fallback = 1, maximum = 1000) {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(String(raw)) || !Number.isSafeInteger(Number(raw)) || Number(raw) > maximum) return null;
  return Number(raw);
}
