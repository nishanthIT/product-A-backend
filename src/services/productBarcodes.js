import { Prisma } from '@prisma/client';

// Keep identifiers as strings. Only checksum-valid GS1 formats have padded aliases.
export function gtin(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim();
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(code) || /^0+$/.test(code)) return null;
  let sum = 0;
  for (let i = code.length - 2, weight = 3; i >= 0; i--, weight = 4 - weight) sum += Number(code[i]) * weight;
  return (10 - sum % 10) % 10 === Number(code.at(-1)) ? code.padStart(14, '0') : null;
}

export function barcodeAliases(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const normalized = gtin(raw);
  if (!normalized) return raw ? [raw] : [];
  return [...new Set([raw, ...[8, 12, 13, 14].filter(length => /^0*$/.test(normalized.slice(0, 14 - length))).map(length => normalized.slice(-length))])];
}

export function barcodeWhere(value, field = '') {
  const aliases = barcodeAliases(value);
  const unit = { barcode: { in: aliases } };
  const cases = [{ caseBarcode: { in: aliases } }, { packagingConfigurations: { some: { caseBarcode: { in: aliases } } } }];
  return { OR: field === 'barcode' ? [unit] : field === 'casebarcode' ? cases : [unit, ...cases] };
}

// Separate indexed branches avoid PostgreSQL's full Product scan for an OR
// combining scalar barcodes with the packaging relation. UNION deduplicates a
// product matched by more than one branch; two distinct ids still mean 409.
export function barcodeCandidateQuery(barcode, field = '') {
  const values = Prisma.join(barcodeAliases(barcode));
  const branches = [];
  if (field !== 'casebarcode') branches.push(Prisma.sql`(SELECT id FROM "Product" WHERE barcode IN (${values}) LIMIT 2)`);
  if (field !== 'barcode') {
    branches.push(Prisma.sql`(SELECT id FROM "Product" WHERE "caseBarcode" IN (${values}) LIMIT 2)`);
    branches.push(Prisma.sql`(SELECT DISTINCT "productId" AS id FROM "ProductPackaging" WHERE "caseBarcode" IN (${values}) LIMIT 2)`);
  }
  return Prisma.sql`SELECT id FROM (${Prisma.join(branches, ' UNION ')}) AS candidates LIMIT 2`;
}

export async function resolveProductBarcode(prisma, barcode, { field = '', include = {}, select, identityOnly = false } = {}) {
  if (!barcodeAliases(barcode).length) return null;
  if (identityOnly) {
    // One snapshot and one database round trip. Join only the at-most-two
    // indexed candidates; no supplier pricing or internal provenance is read.
    const products = await prisma.$queryRaw(Prisma.sql`
      WITH candidates AS (${barcodeCandidateQuery(barcode, field)})
      SELECT p.id, p.title, p."caseSize", p."packetSize", p.barcode, p.img,
        p."retailSize", p."caseBarcode", p.category,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', k.id, 'productId', k."productId", 'caseBarcode', k."caseBarcode",
          'caseGtin', k."caseGtin", 'unitsPerCase', k."unitsPerCase", 'packageSize', k."packageSize"
        ) ORDER BY k."caseGtin") FROM "ProductPackaging" k WHERE k."productId" = p.id), '[]'::jsonb) AS "packagingConfigurations"
      FROM candidates c JOIN "Product" p ON p.id = c.id`);
    assertUnambiguous(products);
    return products.length ? presentBarcodeMatch(products[0], barcode, field) : null;
  }
  const candidates = await prisma.$queryRaw(barcodeCandidateQuery(barcode, field));
  assertUnambiguous(candidates);
  if (!candidates.length) return null;
  const products = await prisma.product.findMany({
    // Recheck the match during hydration in case the catalog changed after the
    // candidate query. The primary key bounds this query to one product.
    where: { id: candidates[0].id, ...barcodeWhere(barcode, field) },
    ...(select
      ? { select: { ...select, packagingConfigurations: { ...select.packagingConfigurations, orderBy: { caseGtin: 'asc' } } } }
      : { include: { ...include, packagingConfigurations: { orderBy: { caseGtin: 'asc' } } } }),
    take: 1,
  });
  return products.length ? presentBarcodeMatch(products[0], barcode, field) : null;
}

function assertUnambiguous(candidates) {
  if (candidates.length > 1) {
    const error = new Error('Barcode matches multiple products; catalog review is required.');
    error.statusCode = 409;
    error.code = 'AMBIGUOUS_BARCODE';
    throw error;
  }
}
function presentBarcodeMatch(product, barcode, field) {
  const aliases = barcodeAliases(barcode);
  const matchedPackaging = field === 'barcode' ? null : product.packagingConfigurations.find(p => aliases.includes(p.caseBarcode)) ?? null;
  return { ...product, matchedPackaging, barcodeMatchType: matchedPackaging ? 'case' : aliases.includes(product.barcode) ? 'unit' : 'legacy_case' };
}

// Legacy edit forms cannot silently invalidate reviewed case configurations.
export async function assertProductMasterWrite(prisma, productId, data) {
  const fields = ['barcode', 'caseBarcode', 'caseSize', 'packetSize'];
  if (!fields.some(field => data[field] !== undefined)) return;
  const current = productId ? await prisma.product.findUnique({ where: { id: productId }, include: { packagingConfigurations: true } }) : null;
  const fail = message => { throw Object.assign(new Error(message), { statusCode: 409, code: 'PRODUCT_MASTER_CONFLICT' }); };
  if (current?.packagingConfigurations.length && fields.some(field => data[field] !== undefined && data[field] !== current[field])) {
    fail('This product has reviewed case configurations. Barcode and packaging changes require a reviewed product-master update.');
  }
  for (const field of ['barcode', 'caseBarcode']) {
    if (!data[field] || data[field] === current?.[field]) continue;
    const conflicts = await prisma.product.findMany({ where: { AND: [barcodeWhere(String(data[field])), ...(productId ? [{ id: { not: productId } }] : [])] }, select: { id: true }, take: 1 });
    if (conflicts.length) fail('Barcode is already assigned to a product or case configuration.');
  }
}
