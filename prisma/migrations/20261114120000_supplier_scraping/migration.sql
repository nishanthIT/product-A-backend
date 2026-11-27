CREATE TABLE "SupplierScrapeJob" (
  id text PRIMARY KEY, supplier text NOT NULL CHECK (supplier IN ('DHAMECHA','BESTWAY')),
  "shopId" text NOT NULL REFERENCES "Shop"(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('QUEUED','RUNNING','PAUSE_REQUESTED','PAUSED','STOP_REQUESTED','STOPPED','INTERRUPTED','AUTH_REQUIRED','COMPLETED','PARTIAL','FAILED','SYNCING','SYNCED')),
  command text, progress jsonb NOT NULL DEFAULT '{}', checkpoint jsonb NOT NULL DEFAULT '{}',
  "leaseOwner" text,"leaseUntil" timestamp, generation integer NOT NULL DEFAULT 0,
  "createdBy" integer,"createdAt" timestamp NOT NULL DEFAULT now(),"updatedAt" timestamp NOT NULL DEFAULT now(),
  "completedAt" timestamp,error text,"reviewToken" text,review jsonb,"syncedAt" timestamp
);
CREATE UNIQUE INDEX "SupplierScrapeJob_active_supplier" ON "SupplierScrapeJob"(supplier)
  WHERE status IN ('QUEUED','RUNNING','PAUSE_REQUESTED','PAUSED','STOP_REQUESTED','AUTH_REQUIRED','INTERRUPTED','SYNCING');
CREATE INDEX "SupplierScrapeJob_status_lease" ON "SupplierScrapeJob"(status,"leaseUntil");
CREATE INDEX "SupplierScrapeJob_shop_created" ON "SupplierScrapeJob"("shopId","createdAt" DESC);
CREATE TABLE "SupplierScrapeLog" (
  id bigserial PRIMARY KEY,"jobId" text NOT NULL REFERENCES "SupplierScrapeJob"(id) ON DELETE CASCADE,
  level text NOT NULL,message text NOT NULL,"createdAt" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX "SupplierScrapeLog_job_id" ON "SupplierScrapeLog"("jobId",id);
CREATE TABLE "SupplierScrapeRecord" (
  id text PRIMARY KEY,"jobId" text NOT NULL REFERENCES "SupplierScrapeJob"(id) ON DELETE CASCADE,
  "sourceKey" text NOT NULL,source jsonb NOT NULL,normalized jsonb NOT NULL,review jsonb,"createdAt" timestamp NOT NULL DEFAULT now(),
  UNIQUE ("jobId","sourceKey")
);
CREATE INDEX "SupplierScrapeRecord_review" ON "SupplierScrapeRecord"("jobId",(review->>'status'),id);
CREATE TABLE "SupplierPromotion" (
  id text PRIMARY KEY,"shopId" text NOT NULL REFERENCES "Shop"(id) ON DELETE RESTRICT,
  "sourceIdentity" text NOT NULL,"versionHash" text NOT NULL,"contextKey" text NOT NULL,
  kind text NOT NULL,metadata jsonb NOT NULL,"createdAt" timestamp NOT NULL DEFAULT now(),
  UNIQUE ("shopId","sourceIdentity","versionHash","contextKey")
);
CREATE TABLE "SupplierCurrentPrice" (
  id text PRIMARY KEY,"shopId" text NOT NULL REFERENCES "Shop"(id) ON DELETE RESTRICT,
  "productId" text NOT NULL REFERENCES "Product"(id) ON DELETE RESTRICT,
  "productAtShopId" text NOT NULL REFERENCES "ProductAtShop"(id) ON DELETE RESTRICT,
  "priceTierId" text REFERENCES "PriceTier"(id) ON DELETE RESTRICT,
  "configurationKey" text NOT NULL,"pricingContextKey" text NOT NULL,
  "regularPrice" numeric(12,2) CHECK ("regularPrice">0),"promotionPrice" numeric(12,2) CHECK ("promotionPrice">0),
  "supplierCurrentPrice" numeric(12,2) CHECK ("supplierCurrentPrice">0),"effectivePrice" numeric(12,2) NOT NULL CHECK ("effectivePrice">0),
  currency text NOT NULL DEFAULT 'GBP' CHECK (currency='GBP'),"promotionId" text REFERENCES "SupplierPromotion"(id) ON DELETE RESTRICT,
  "validFrom" timestamp,"validUntil" timestamp,"sourcePricing" jsonb NOT NULL,"observedAt" timestamp NOT NULL,
  "updatedAt" timestamp NOT NULL DEFAULT now(),"jobId" text REFERENCES "SupplierScrapeJob"(id) ON DELETE RESTRICT,
  revision integer NOT NULL DEFAULT 1,"manualOverride" boolean NOT NULL DEFAULT false,
  UNIQUE ("productAtShopId","configurationKey","pricingContextKey"),
  CHECK ("validUntil" IS NULL OR "validFrom" IS NULL OR "validUntil">"validFrom")
);
CREATE UNIQUE INDEX "SupplierCurrentPrice_tier_context" ON "SupplierCurrentPrice"("priceTierId","pricingContextKey") WHERE "priceTierId" IS NOT NULL;
CREATE INDEX "SupplierCurrentPrice_shop_product" ON "SupplierCurrentPrice"("shopId","productId");
CREATE INDEX "SupplierCurrentPrice_product_context" ON "SupplierCurrentPrice"("productId","pricingContextKey");
CREATE INDEX "SupplierCurrentPrice_expiry" ON "SupplierCurrentPrice"("validUntil") WHERE "validUntil" IS NOT NULL;
CREATE TABLE "SupplierPriceHistory" (
  id text PRIMARY KEY,"currentPriceId" text NOT NULL REFERENCES "SupplierCurrentPrice"(id) ON DELETE RESTRICT,
  "jobId" text REFERENCES "SupplierScrapeJob"(id) ON DELETE RESTRICT,"sourceKey" text NOT NULL,
  "regularPrice" numeric(12,2),"promotionPrice" numeric(12,2),"supplierCurrentPrice" numeric(12,2),"effectivePrice" numeric(12,2) NOT NULL,
  currency text NOT NULL,"promotionId" text REFERENCES "SupplierPromotion"(id) ON DELETE RESTRICT,
  "observedAt" timestamp NOT NULL,"recordKind" text NOT NULL DEFAULT 'SCRAPE',"sourceReference" jsonb NOT NULL,
  UNIQUE ("jobId","sourceKey","currentPriceId")
);
CREATE INDEX "SupplierPriceHistory_configuration_time" ON "SupplierPriceHistory"("currentPriceId","observedAt" DESC,id);
CREATE INDEX "SupplierPriceHistory_job" ON "SupplierPriceHistory"("jobId");
CREATE TABLE "SupplierPriceOutbox" (
  id bigserial PRIMARY KEY,"jobId" text REFERENCES "SupplierScrapeJob"(id) ON DELETE RESTRICT,
  "shopId" text NOT NULL REFERENCES "Shop"(id) ON DELETE RESTRICT,"productIds" jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',attempts integer NOT NULL DEFAULT 0,
  "createdAt" timestamp NOT NULL DEFAULT now(),"updatedAt" timestamp NOT NULL DEFAULT now(),error text
);
CREATE INDEX "SupplierPriceOutbox_pending" ON "SupplierPriceOutbox"(status,id);
CREATE FUNCTION supplier_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Supplier price history is append-only'; END $$;
CREATE TRIGGER "SupplierPriceHistory_immutable" BEFORE UPDATE OR DELETE ON "SupplierPriceHistory" FOR EACH ROW EXECUTE FUNCTION supplier_history_immutable();

-- Manual edits remain authoritative, including older routes which update only
-- compatibility fields. Current records and manual history move atomically.
CREATE FUNCTION supplier_manual_price() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c record; effective numeric; promo numeric; original numeric; deadline timestamp;
BEGIN
  IF current_setting('paymi.supplier_sync',true)='on' THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='ProductAtShop' THEN
    IF NEW.price IS NOT DISTINCT FROM OLD.price AND NEW."offerPrice" IS NOT DISTINCT FROM OLD."offerPrice"
      AND NEW."offerExpiryDate" IS NOT DISTINCT FROM OLD."offerExpiryDate" AND NEW."offerPriceSource" IS NOT DISTINCT FROM OLD."offerPriceSource" THEN RETURN NEW; END IF;
    IF NEW."offerPriceSource"='SUPPLIER_SYNC_CURRENT' THEN
      NEW."offerPriceSource":=NULL;NEW."offerPrice":=NULL;NEW."sourcePricing":=NEW."sourcePricing"-'current';
    END IF;
    original:=NEW.price;
    promo:=CASE WHEN NEW."offerPrice">0 AND NEW."offerExpiryDate">now() THEN NEW."offerPrice" ELSE NULL END;
    deadline:=CASE WHEN promo IS NOT NULL THEN NEW."offerExpiryDate" ELSE NULL END;
    effective:=COALESCE(promo,original);
    NEW."priceObservedAt":=now();NEW."updatedAt":=now();
  ELSE
    IF NEW.price IS NOT DISTINCT FROM OLD.price THEN RETURN NEW; END IF;
    original:=NEW.price;effective:=NEW.price;promo:=NULL;
    NEW."sourcePricing":=NEW."sourcePricing"-'current';
    NEW."priceObservedAt":=now();
  END IF;
  IF effective IS NULL OR effective<=0 THEN
    UPDATE "SupplierCurrentPrice" SET "manualOverride"=true,"updatedAt"=now()
      WHERE (TG_TABLE_NAME='ProductAtShop' AND "productAtShopId"=NEW.id AND "priceTierId" IS NULL)
        OR (TG_TABLE_NAME='PriceTier' AND "priceTierId"=NEW.id);
    RETURN NEW;
  END IF;
  FOR c IN UPDATE "SupplierCurrentPrice" SET "regularPrice"=original,"promotionPrice"=promo,"supplierCurrentPrice"=NULL,
    "effectivePrice"=effective,"validFrom"=NULL,"validUntil"=deadline,"promotionId"=NULL,"manualOverride"=true,"updatedAt"=now(),"observedAt"=now(),revision=revision+1
    WHERE (TG_TABLE_NAME='ProductAtShop' AND "productAtShopId"=NEW.id AND "priceTierId" IS NULL)
      OR (TG_TABLE_NAME='PriceTier' AND "priceTierId"=NEW.id) RETURNING * LOOP
    INSERT INTO "SupplierPriceHistory"(id,"currentPriceId","sourceKey","regularPrice","promotionPrice","effectivePrice",currency,"observedAt","recordKind","sourceReference")
      VALUES(gen_random_uuid()::text,c.id,'manual:'||gen_random_uuid()::text,original,promo,effective,'GBP',now(),'MANUAL','{}');
    INSERT INTO "SupplierPriceOutbox"("shopId","productIds") VALUES(c."shopId",jsonb_build_array(c."productId"));
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductAtShop_supplier_manual_price" BEFORE UPDATE ON "ProductAtShop" FOR EACH ROW EXECUTE FUNCTION supplier_manual_price();
CREATE TRIGGER "PriceTier_supplier_manual_price" BEFORE UPDATE ON "PriceTier" FOR EACH ROW EXECUTE FUNCTION supplier_manual_price();
