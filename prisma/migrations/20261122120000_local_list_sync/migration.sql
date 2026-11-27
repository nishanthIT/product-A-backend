-- Receipts are deliberately retained: offline devices can replay after long absences.
CREATE TABLE IF NOT EXISTS "ListSyncReceipt" (
  "principal" TEXT NOT NULL,
  "operationId" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "result" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("principal", "operationId")
);
CREATE INDEX IF NOT EXISTS "ListProduct_listId_idx" ON "ListProduct"("listId");
