-- The legacy Dhamecha-only check predates the shared supplier current selector.
ALTER TABLE "ProductAtShop" DROP CONSTRAINT IF EXISTS "ProductAtShop_offerPriceSource_supported";
ALTER TABLE "ProductAtShop" ADD CONSTRAINT "ProductAtShop_offerPriceSource_supported"
  CHECK ("offerPriceSource" IS NULL OR "offerPriceSource" IN ('DHAMECHA_CURRENT','SUPPLIER_SYNC_CURRENT'));
ALTER TABLE "SupplierScrapeRecord"
  ADD COLUMN corrections jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN "correctionLog" jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN "editVersion" integer NOT NULL DEFAULT 0;
ALTER TABLE "SupplierScrapeJob" ADD COLUMN "syncRecordIds" jsonb;
