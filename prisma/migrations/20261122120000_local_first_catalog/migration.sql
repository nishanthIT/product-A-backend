-- A transactional counter, not a sequence: readers never pass an uncommitted
-- lower revision. One compact state row per identity, including permanent tombstones.
CREATE TABLE IF NOT EXISTS "CatalogRevision" (id integer PRIMARY KEY DEFAULT 1 CHECK(id=1), revision bigint NOT NULL DEFAULT 0);
INSERT INTO "CatalogRevision"(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS "CatalogProductVersion" (
  "productId" text PRIMARY KEY, revision bigint NOT NULL UNIQUE, deleted boolean NOT NULL DEFAULT false,
  "changedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "ProductUsage" (
  "productId" text PRIMARY KEY, "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastUsedAt" timestamp(3)
);
CREATE INDEX IF NOT EXISTS "ProductUsage_lastUsedAt_idx" ON "ProductUsage"("lastUsedAt");
CREATE TABLE IF NOT EXISTS "CatalogProductDeletion" (
  "productId" text PRIMARY KEY, "deletedAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, snapshot jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "ListProduct_listId_idx" ON "ListProduct"("listId");
CREATE INDEX IF NOT EXISTS "ListProduct_productAtShopId_idx" ON "ListProduct"("productAtShopId");
CREATE INDEX IF NOT EXISTS "ProductAtShop_productId_idx" ON "ProductAtShop"("productId");
CREATE INDEX IF NOT EXISTS "ProductUsage_effective_use_idx" ON "ProductUsage"((COALESCE("lastUsedAt","createdAt")));

-- Acquire the revision gate before row locks, including bulk SQL statements.
-- This prevents product-row/counter lock inversions between concurrent imports.
-- Reads and usage telemetry never take this gate and remain non-blocking.
CREATE OR REPLACE FUNCTION paymi_catalog_write_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM "CatalogRevision" WHERE id=1 FOR UPDATE;
  RETURN NULL;
END $$;
DO $$ DECLARE tbl text; BEGIN
  FOREACH tbl IN ARRAY ARRAY['Product','ProductAtShop','ProductPackaging','PriceTier','SupplierCurrentPrice','Shop','BundlePromotion','BundlePromotionBuyItem','BundlePromotionGetItem'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS paymi_catalog_write_gate ON %I',tbl);
    EXECUTE format('CREATE TRIGGER paymi_catalog_write_gate BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION paymi_catalog_write_gate()',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION paymi_catalog_touch(pid text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE rev bigint;
BEGIN
  IF pid IS NULL THEN RETURN; END IF;
  UPDATE "CatalogRevision" SET revision=revision+1 WHERE id=1 RETURNING revision INTO rev;
  INSERT INTO "CatalogProductVersion"("productId",revision,deleted,"changedAt")
    VALUES(pid,rev,NOT EXISTS(SELECT 1 FROM "Product" WHERE id=pid),clock_timestamp())
    ON CONFLICT("productId") DO UPDATE SET revision=EXCLUDED.revision,deleted=EXCLUDED.deleted,"changedAt"=EXCLUDED."changedAt";
END $$;

CREATE OR REPLACE FUNCTION paymi_catalog_product_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF EXISTS(SELECT 1 FROM "CatalogProductDeletion" WHERE "productId"=NEW.id) THEN
      RAISE EXCEPTION 'Deleted product identity cannot be reused' USING ERRCODE='23514';
    END IF;
    INSERT INTO "ProductUsage"("productId") VALUES(NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  PERFORM paymi_catalog_touch(CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS paymi_catalog_product ON "Product";
CREATE TRIGGER paymi_catalog_product AFTER INSERT OR UPDATE OR DELETE ON "Product" FOR EACH ROW EXECUTE FUNCTION paymi_catalog_product_changed();

CREATE OR REPLACE FUNCTION paymi_catalog_child_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oldpid text; newpid text; oldbundle text; newbundle text; relatedpid text;
BEGIN
  IF TG_TABLE_NAME='PriceTier' THEN
    IF TG_OP<>'INSERT' THEN SELECT "productId" INTO oldpid FROM "ProductAtShop" WHERE id=OLD."productAtShopId"; END IF;
    IF TG_OP<>'DELETE' THEN SELECT "productId" INTO newpid FROM "ProductAtShop" WHERE id=NEW."productAtShopId"; END IF;
  ELSE
    IF TG_OP<>'INSERT' THEN oldpid:=OLD."productId"; END IF;
    IF TG_OP<>'DELETE' THEN newpid:=NEW."productId"; END IF;
  END IF;
  IF oldpid IS NOT NULL AND oldpid IS DISTINCT FROM newpid THEN PERFORM paymi_catalog_touch(oldpid); END IF;
  IF newpid IS NOT NULL THEN PERFORM paymi_catalog_touch(newpid); END IF;
  -- A free-item change also changes the offer cached on every buy product.
  IF TG_TABLE_NAME IN ('BundlePromotionBuyItem','BundlePromotionGetItem') THEN
    IF TG_OP<>'INSERT' THEN oldbundle:=OLD."bundlePromotionId"; END IF;
    IF TG_OP<>'DELETE' THEN newbundle:=NEW."bundlePromotionId"; END IF;
    FOR relatedpid IN
      SELECT "productId" FROM "BundlePromotionBuyItem" WHERE "bundlePromotionId" IN (oldbundle,newbundle)
      UNION SELECT "productId" FROM "BundlePromotionGetItem" WHERE "bundlePromotionId" IN (oldbundle,newbundle)
      ORDER BY 1
    LOOP
      IF relatedpid IS DISTINCT FROM oldpid AND relatedpid IS DISTINCT FROM newpid THEN PERFORM paymi_catalog_touch(relatedpid); END IF;
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
DO $$ DECLARE tbl text; BEGIN
  FOREACH tbl IN ARRAY ARRAY['ProductAtShop','ProductPackaging','PriceTier','SupplierCurrentPrice','BundlePromotionBuyItem','BundlePromotionGetItem'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS paymi_catalog_child ON %I',tbl);
    EXECUTE format('CREATE TRIGGER paymi_catalog_child AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION paymi_catalog_child_changed()',tbl);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION paymi_catalog_shop_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid text;
BEGIN
  IF (OLD.name,OLD.address,OLD.mobile,OLD."shopType") IS NOT DISTINCT FROM (NEW.name,NEW.address,NEW.mobile,NEW."shopType") THEN RETURN NULL; END IF;
  FOR pid IN SELECT "productId" FROM "ProductAtShop" WHERE "shopId"=NEW.id ORDER BY "productId" LOOP PERFORM paymi_catalog_touch(pid); END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS paymi_catalog_shop ON "Shop";
CREATE TRIGGER paymi_catalog_shop AFTER UPDATE ON "Shop" FOR EACH ROW EXECUTE FUNCTION paymi_catalog_shop_changed();
CREATE OR REPLACE FUNCTION paymi_catalog_bundle_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid text;
BEGIN
  FOR pid IN SELECT "productId" FROM "BundlePromotionBuyItem" WHERE "bundlePromotionId"=NEW.id
    UNION SELECT "productId" FROM "BundlePromotionGetItem" WHERE "bundlePromotionId"=NEW.id ORDER BY 1 LOOP PERFORM paymi_catalog_touch(pid); END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS paymi_catalog_bundle ON "BundlePromotion";
CREATE TRIGGER paymi_catalog_bundle AFTER UPDATE ON "BundlePromotion" FOR EACH ROW EXECUTE FUNCTION paymi_catalog_bundle_changed();

CREATE OR REPLACE FUNCTION paymi_catalog_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid text;
BEGIN
  SELECT "productId" INTO pid FROM "ProductAtShop" WHERE id=NEW."productAtShopId";
  IF pid IS NOT NULL THEN
    INSERT INTO "ProductUsage"("productId","lastUsedAt") VALUES(pid,clock_timestamp())
      ON CONFLICT("productId") DO UPDATE SET "lastUsedAt"=EXCLUDED."lastUsedAt"
      WHERE "ProductUsage"."lastUsedAt" IS NULL OR "ProductUsage"."lastUsedAt" < now()-interval '1 hour';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS paymi_catalog_list_usage ON "ListProduct";
CREATE TRIGGER paymi_catalog_list_usage AFTER INSERT OR UPDATE ON "ListProduct" FOR EACH ROW EXECUTE FUNCTION paymi_catalog_usage();

-- Database-level protection also covers legacy/direct deletion paths. Historical
-- rows must never be removed just to make a catalogue clean-up succeed.
CREATE OR REPLACE FUNCTION paymi_catalog_protection(pid text) RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN EXISTS(SELECT 1 FROM "ListProduct" l JOIN "ProductAtShop" s ON s.id=l."productAtShopId" WHERE s."productId"=pid) THEN 'shopping lists' END,
    CASE WHEN EXISTS(SELECT 1 FROM "PriceReport" WHERE "productId"=pid) THEN 'price reports' END,
    CASE WHEN EXISTS(SELECT 1 FROM "ProductPromotion" h JOIN "ProductAtShop" s ON s.id=h."productAtShopId" WHERE s."productId"=pid) THEN 'promotion history' END,
    CASE WHEN EXISTS(SELECT 1 FROM "ActionLog" WHERE "productId"=pid) THEN 'activity history' END,
    CASE WHEN EXISTS(SELECT 1 FROM "ExpiryProduct" WHERE "productId"=pid) THEN 'expiry records' END,
    CASE WHEN EXISTS(SELECT 1 FROM "WasteRecord" WHERE "productId"=pid) THEN 'waste records' END,
    CASE WHEN EXISTS(SELECT 1 FROM "SupermarketProductState" WHERE "productId"=pid) THEN 'supermarket inventory' END,
    CASE WHEN EXISTS(SELECT 1 FROM "SupplierCurrentPrice" WHERE "productId"=pid) THEN 'supplier price history' END,
    CASE WHEN EXISTS(SELECT 1 FROM "BundlePromotionBuyItem" WHERE "productId"=pid) OR EXISTS(SELECT 1 FROM "BundlePromotionGetItem" WHERE "productId"=pid) THEN 'bundle promotions' END,
    CASE WHEN EXISTS(SELECT 1 FROM "_ProductToPromotion" WHERE "A"=pid) THEN 'promotions' END
  ],NULL)
$$;
CREATE OR REPLACE FUNCTION paymi_catalog_before_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE reasons text[];
BEGIN
  -- Block a concurrent list FK insertion until the protection check/deletion commits.
  PERFORM id FROM "ProductAtShop" WHERE "productId"=OLD.id ORDER BY id FOR UPDATE;
  reasons:=paymi_catalog_protection(OLD.id);
  IF cardinality(reasons)>0 THEN RAISE EXCEPTION 'Product is protected by %',array_to_string(reasons,', ') USING ERRCODE='23503'; END IF;
  INSERT INTO "CatalogProductDeletion"("productId",snapshot) VALUES(OLD.id,to_jsonb(OLD)) ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS paymi_catalog_delete_protection ON "Product";
CREATE TRIGGER paymi_catalog_delete_protection BEFORE DELETE ON "Product" FOR EACH ROW EXECUTE FUNCTION paymi_catalog_before_delete();

-- Existing products start their observation period now; absence of historic
-- telemetry is not evidence that a product was unused for 30+ days.
INSERT INTO "ProductUsage"("productId") SELECT id FROM "Product" ON CONFLICT DO NOTHING;
DO $$ DECLARE pid text; BEGIN
  FOR pid IN SELECT id FROM "Product" WHERE id NOT IN (SELECT "productId" FROM "CatalogProductVersion") ORDER BY id LOOP
    PERFORM paymi_catalog_touch(pid);
  END LOOP;
END $$;
