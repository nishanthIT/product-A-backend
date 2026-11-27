// One selector for scanning, comparison and list totals. Undated legacy offers
// remain inactive. Verified supplier observations select their displayed current
// amount explicitly, retaining unknown originals instead of inventing discounts.
export const supplierPriceSelect = {
  id: true, shopId: true, price: true, offerPrice: true, offerPriceSource: true,
  outOfStock: true, card_aiel_number: true, locationCode: true,
  offerExpiryDate: true, unitsPerPack: true, packagingId: true,
  pricedUnitSize: true, priceObservedAt: true, sourcePricing: true,
  shop: { select: { name: true, address: true } },
  priceTiers: { select: { id: true, quantity: true, price: true, packagingId: true, priceObservedAt: true, sourcePricing: true } },
};

/** Supplier zeroes mean no observation, not a free offer. Free bundle items
 * have their own explicit flags and do not pass through price ranking. */
export function positivePrice(value) {
  if (value == null || typeof value === 'boolean' || typeof value === 'string' && !value.trim()) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}
export function priceRank(value) { return positivePrice(value) ?? Infinity; }
export function lowestPriced(rows, { perUnit = false } = {}) {
  let lowest = null, amount = Infinity;
  for (const row of rows) {
    if (row.outOfStock) continue;
    const pricing = getEffectivePrice(row);
    const candidate = priceRank(perUnit ? pricing.unitPrice : pricing.price);
    if (candidate < amount) { lowest = row; amount = candidate; }
  }
  return lowest;
}

// Legacy unlinked tiers count base packs. Verified supplier tiers count retail
// units even when the association's base price is still a case total.
export function priceTierUnits(tier, baseUnitsPerPack = 1) {
  return tier.packagingId || tier.sourcePricing?.quantityBasis === 'RETAIL_UNITS'
    ? tier.quantity : tier.quantity * baseUnitsPerPack;
}

export function retailTierFields(tier) {
  if (tier.sourcePricing?.quantityBasis !== 'RETAIL_UNITS') return {};
  return {
    quantityBasis: 'RETAIL_UNITS',
    unitsIncluded: tier.quantity,
    unitPrice: positivePrice(tier.price) == null ? null : Number(tier.price) / tier.quantity,
  };
}

export function getEffectivePrice(row, now = new Date()) {
  const placeholder = row.shop?.name === 'Unknown Shop';
  const current = !placeholder && row.offerPriceSource === 'SUPPLIER_SYNC_CURRENT' ? row.sourcePricing?.current : null;
  if (current && positivePrice(current.effectivePrice) !== null) {
    const applicable = (!current.validFrom || new Date(current.validFrom) <= now) && (!current.validUntil || new Date(current.validUntil) > now);
    const regular = positivePrice(current.regularPrice);
    const promotion = positivePrice(current.promotionPrice);
    const price = applicable ? Number(current.effectivePrice) : regular;
    const unitsPerPack = row.unitsPerPack ?? 1;
    return { price, originalPrice: regular, offerPrice: applicable ? promotion : null,
      hasActiveOffer: Boolean(applicable && promotion != null && regular != null && price < regular),
      isSupplierCurrentPrice: applicable, unitsPerPack, unitPrice: price == null ? null : price / unitsPerPack,
      packagingId: row.packagingId ?? null, pricedUnitSize: row.pricedUnitSize ?? null, priceObservedAt: row.priceObservedAt ?? null };
  }
  const originalPrice = placeholder ? null : positivePrice(row.price);
  const offerPrice = placeholder ? null : positivePrice(row.offerPrice);
  const importedCurrent = row.offerPriceSource === 'DHAMECHA_CURRENT' && offerPrice > 0;
  const datedOffer = offerPrice != null && row.offerExpiryDate != null && new Date(row.offerExpiryDate) > now;
  const price = importedCurrent || datedOffer ? offerPrice : originalPrice;
  const unitsPerPack = row.unitsPerPack ?? 1;
  return {
    price, originalPrice, offerPrice,
    hasActiveOffer: Boolean(datedOffer || (importedCurrent && row.sourcePricing?.promotion === true && offerPrice < originalPrice)),
    isSupplierCurrentPrice: importedCurrent,
    unitsPerPack,
    unitPrice: price == null ? null : price / unitsPerPack,
    packagingId: row.packagingId ?? null,
    pricedUnitSize: row.pricedUnitSize ?? null,
    priceObservedAt: row.priceObservedAt ?? null,
  };
}

export function presentSupplierPrice(row, matchedPackaging = null) {
  const base = getEffectivePrice(row);
  const tiers = (row.priceTiers || []).filter(t => positivePrice(t.price) !== null).map(t => ({
    id: t.id, quantity: t.quantity, price: Number(t.price), packagingId: t.packagingId ?? null,
    priceObservedAt: t.priceObservedAt ?? null,
    ...retailTierFields(t),
    ...(t.sourcePricing?.current ? { originalPrice: positivePrice(t.sourcePricing.current.regularPrice) } : {}),
  }));
  // A case scan may only select that exact case. Never silently return a unit
  // price (or a different case's price) as the price of the scanned case.
  let scannedPrice = null;
  if (matchedPackaging) {
    if (row.packagingId === matchedPackaging.id) scannedPrice = { ...base, type: 'base' };
    else {
      const tier = tiers.find(t => t.packagingId === matchedPackaging.id);
      if (tier) scannedPrice = { ...tier, unitsPerPack: tier.quantity, unitPrice: tier.price / tier.quantity, type: 'case_tier' };
    }
  }
  return {
    shopId: row.shopId, productAtShopId: row.id,
    name: row.shop?.name, location: row.shop?.address,
    ...base, effectivePrice: base.price, offerExpiryDate: row.offerExpiryDate ?? null,
    priceTiers: tiers, scannedPrice,
    ...(matchedPackaging && {
      basePrice: base.price,
      price: scannedPrice?.price ?? null,
      effectivePrice: scannedPrice?.price ?? null,
      originalPrice: scannedPrice && Object.hasOwn(scannedPrice, 'originalPrice') ? scannedPrice.originalPrice : scannedPrice?.price ?? null,
      offerPrice: scannedPrice?.offerPrice ?? null,
      hasActiveOffer: scannedPrice?.hasActiveOffer ?? false,
      isSupplierCurrentPrice: scannedPrice?.isSupplierCurrentPrice ?? false,
      unitPrice: scannedPrice?.unitPrice ?? null,
      unitsPerPack: matchedPackaging.unitsPerCase,
      pricedUnitSize: matchedPackaging.packageSize,
      packagingId: matchedPackaging.id,
      availableForScannedPackaging: scannedPrice !== null,
    }),
  };
}
