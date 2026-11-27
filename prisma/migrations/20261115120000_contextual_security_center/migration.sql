-- Additive rollout: event data and old manual controls remain compatible.
CREATE TABLE "SecurityIncident" (
  "id" TEXT PRIMARY KEY,
  "dedupeKey" TEXT NOT NULL,
  "groupingKey" TEXT NOT NULL,
  "subjectKey" TEXT,
  "username" TEXT,
  "userType" TEXT,
  "accountRole" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "rule" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "riskScore" INTEGER NOT NULL DEFAULT 0 CHECK ("riskScore" BETWEEN 0 AND 100),
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "telemetryExpiresAt" TIMESTAMP(3) NOT NULL,
  "requestCount" INTEGER NOT NULL DEFAULT 0,
  "uniqueRecords" INTEGER NOT NULL DEFAULT 0,
  "responseBytes" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "signals" JSONB NOT NULL,
  "endpoints" JSONB NOT NULL,
  "evidence" JSONB NOT NULL,
  "decisions" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "automaticActionCount" INTEGER NOT NULL DEFAULT 0,
  "verified" BOOLEAN NOT NULL DEFAULT FALSE,
  "confirmedBy" INTEGER,
  "warningIssuedAt" TIMESTAMP(3),
  "closedAt" TIMESTAMP(3),
  "telemetryPurgedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "SecurityIncident_dedupeKey_key" ON "SecurityIncident"("dedupeKey");
CREATE INDEX "SecurityIncident_subjectKey_lastSeenAt_idx" ON "SecurityIncident"("subjectKey", "lastSeenAt");
CREATE INDEX "SecurityIncident_groupingKey_firstSeenAt_idx" ON "SecurityIncident"("groupingKey", "firstSeenAt");
CREATE INDEX "SecurityIncident_category_status_lastSeenAt_idx" ON "SecurityIncident"("category", "status", "lastSeenAt");
CREATE INDEX "SecurityIncident_telemetryExpiresAt_idx" ON "SecurityIncident"("telemetryExpiresAt");
CREATE INDEX "SecurityIncident_status_lastSeenAt_idx" ON "SecurityIncident"("status", "lastSeenAt");

CREATE TABLE "SecurityAccountState" (
  "subjectKey" TEXT PRIMARY KEY,
  "username" TEXT,
  "accountRole" TEXT NOT NULL,
  "warningCount" INTEGER NOT NULL DEFAULT 0,
  "warningIncidentIds" JSONB NOT NULL,
  "warningRule" TEXT,
  "warningExpiresAt" TIMESTAMP(3),
  "lastWarningAt" TIMESTAMP(3),
  "lastWarningIncidentId" TEXT,
  "acknowledgedAt" TIMESTAMP(3),
  "restrictedUntil" TIMESTAMP(3),
  "blockedAt" TIMESTAMP(3),
  "blockSource" TEXT,
  "blockReason" TEXT,
  "blockIncidentId" TEXT,
  "blockEvidence" JSONB,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "SecurityAccountState_blockedAt_idx" ON "SecurityAccountState"("blockedAt");
CREATE INDEX "SecurityAccountState_warningExpiresAt_idx" ON "SecurityAccountState"("warningExpiresAt");

CREATE TABLE "SecurityCandidate" (
  "id" TEXT PRIMARY KEY,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "context" JSONB NOT NULL,
  "details" JSONB NOT NULL
);
CREATE INDEX "SecurityCandidate_processedAt_nextAttemptAt_idx" ON "SecurityCandidate"("processedAt", "nextAttemptAt");
CREATE INDEX "SecurityCandidate_createdAt_idx" ON "SecurityCandidate"("createdAt");

-- All rollout starts in observation mode; retention cannot be extended by stale policy.
UPDATE "SecurityPolicy" SET "values" = "values" || '{"enforcementMode":0,"retentionDays":10}'::jsonb;
-- Prior volume-only automated restrictions must not continue penalizing customers.
-- Preserve their records and all manually applied restrictions for review.
UPDATE "SecurityRestriction" SET "liftedAt" = CURRENT_TIMESTAMP
WHERE "source" = 'automatic' AND "scope" = 'catalogue' AND "liftedAt" IS NULL;

CREATE INDEX "CacheEntry_type_expiresAt_idx" ON "CacheEntry"("type", "expiresAt");
