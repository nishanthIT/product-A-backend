-- Additive index for the legacy case-barcode branch of product scans.
CREATE INDEX IF NOT EXISTS "Product_caseBarcode_idx" ON "Product"("caseBarcode");
