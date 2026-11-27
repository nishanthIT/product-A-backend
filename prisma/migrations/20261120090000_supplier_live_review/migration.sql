-- Scraping and explicitly approved synchronization may run independently.
ALTER TABLE "SupplierScrapeJob" DROP CONSTRAINT "SupplierScrapeJob_supplier_check";
ALTER TABLE "SupplierScrapeJob" ADD CONSTRAINT "SupplierScrapeJob_supplier_check"
  CHECK (supplier IN ('DHAMECHA','BESTWAY','COSTCUTTER'));
ALTER TABLE "SupplierScrapeJob"
  ADD COLUMN "syncStatus" text NOT NULL DEFAULT 'IDLE' CHECK ("syncStatus" IN ('IDLE','RUNNING','COMPLETED','FAILED')),
  ADD COLUMN "syncError" text,
  ADD COLUMN "approvedReviewToken" text;
-- Retain a previously confirmed batch across the additive migration.
UPDATE "SupplierScrapeJob" SET "syncStatus"='RUNNING',"approvedReviewToken"="reviewToken" WHERE status='SYNCING';
UPDATE "SupplierScrapeJob" SET "syncStatus"='COMPLETED',"approvedReviewToken"="reviewToken" WHERE status='SYNCED';
UPDATE "SupplierScrapeRecord" r SET review=r.review || jsonb_build_object('reviewToken',j."reviewToken")
  FROM "SupplierScrapeJob" j WHERE r."jobId"=j.id AND r.review IS NOT NULL AND j."reviewToken" IS NOT NULL;
CREATE INDEX "SupplierScrapeJob_sync_pending" ON "SupplierScrapeJob"("updatedAt") WHERE "syncStatus"='RUNNING';
CREATE INDEX "SupplierScrapeRecord_snapshot" ON "SupplierScrapeRecord"("jobId",(review->>'reviewToken'),(review->>'status'));
