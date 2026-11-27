# Contextual Security Center — implementation and operations

Updated 18 November 2026 (Asia/Kolkata). This changes the existing backend, `/security` admin page and authenticated web/mobile shells. The targeted database migration was applied to the configured database on 18 November after correcting a Node connection timeout; this is not a frontend/mobile deployment record. The original JavaScript syntax error and a later overview SQL alias error are fixed.

## Fixing the reported startup error

PostgreSQL `42P01` means a required relation is absent. The contextual rebuild adds `SecurityIncident`, `SecurityAccountState` and `SecurityCandidate`; generating Prisma alone does not create them. Startup now diagnoses the missing table without printing connection details or SQL. It keeps the backend closed when required security state is unavailable.

From `product-A-backend`, with the intended database configured and reachable:

```sh
npm run security:migrate
npm run security:migrate -- --apply
npx prisma generate
npm run dev
```

The first command is a read-only preview. Review its database-side effects before applying: three additive tables and indexes, initial monitor-only policy, ten-day telemetry retention, and lifting **old automatic catalogue restrictions**. Manual restrictions and authentication lockouts are retained. The dedicated runner applies only `20261115120000_contextual_security_center`, rather than every unrelated pending migration in this working tree. It uses a transaction, advisory lock, migration checksum and Prisma ledger, refuses partial/unrecorded tables, and validates generated columns on a repeat run. An interrupted transaction rolls back. An already-applied run preserves later policy changes.

The migration runner now allows three seconds per address-family connection attempt and retries transient connection failures up to three times before any SQL runs. This fixes the observed Node default of 250ms abandoning a working IPv4 route whose TCP handshake took about 315ms, while IPv6 was unreachable. It preserves the configured hostname and TLS settings. A remaining `ETIMEDOUT` reports its phase; check network reachability if the phase is `connect`. Never replay an uncertain COMMIT automatically: run the read-only preview if the report says `recheckRequired`. If it reports a partial schema/checksum mismatch, reconcile the actual migration state before proceeding. Do not reset a database containing business data to solve this error.

## Architecture and causes of false positives

The backend is Node/Express using ES modules, Prisma/PostgreSQL, Redis and authenticated Socket.IO rooms. The admin is React/Vite; mobile is Expo/React Native. Existing signed JWTs, browser HttpOnly cookies, mobile secure token storage, session-version checks, revoked sessions, server-reloaded company/shop memberships and tenant authorization remain in place. The existing release intentionally disables subscription billing enforcement; this change does not invent a paywall or infer subscription entitlements from the client.

The old request middleware counted distinct returned products, prices, searches and pages as abuse quotas. An authorized response containing thousands of products could exhaust a quota by itself. Retries then accumulated violations and automatic restrictions. Sampling each eighth violation still produced large volumes of duplicate events. Blanket handling of 404 responses also confused ordinary barcode misses with forbidden access. Persistent per-request quota/lease writes increased database work. These mechanisms explained why normal staff and customer activity looked dangerous.

Normal workflows include paginated catalogue lists, product-ID selection, batches of transfers, barcode scans and retries, product searches, comparison payloads, dashboards and concurrent refreshes. The replacement recognizes server routes and observes actual authorization outcomes. Returned row count, response size, shared IPs, role alone and client headers are not proof of abuse. Company permissions still affect bounded capacity allowances; employee identity does not bypass authorization or detection. Internal supplier import jobs remain separate from external API activity.

## Detection and processing

`securityDetection.js` keeps bounded per-subject observation windows (default five minutes). Authenticated accounts are grouped by verified identity, including activity from their sessions in one API process; unrelated office accounts are not merged by IP. Values are bounded and identifiers hashed before retained evidence. Risk is the sum of observed contributions, capped at 100:

| Signal | Weight | Default evidence requirement |
|---|---:|---|
| Elevated lookup rate | 10 | At least 80 lookups/minute; insufficient alone |
| Sequential identifiers | 30 | Broad lookups, mostly adjacent values and ascending request order |
| Predominantly missing identifiers | 25 | At least 30 misses, 75% miss ratio and broad lookups |
| Forbidden targets | 35 | At least eight denials across three distinct targets |
| Invalid pagination | 25 | Repeated rejected pagination attempts |
| Authentication failures | 30 | At least ten failures; ordinary expiry/missing login is excluded |
| Unknown-route probing | 25 | Repeated requests across at least ten unknown paths |
| Machine-paced lookups | 25 | Broad lookups and a sufficiently regular sub-200ms timing sample |
| Sustained enumeration | 15 | Broad sequential lookup activity plus elevated lookup rate |

Default score bands are 25/50/70/85. Settings validate ordering and bounds; the UI uses the server's persisted severity. Usually at least two signals are needed for an incident. Repeated credential failures, substantial denials, manipulated pagination or sustained route probing can produce an observation independently. Automatic warning eligibility requires at least two strong signals. A high score does not authorize an indefinite block.

Observations run after response delivery. At most one candidate per subject per minute enters the durable queue. Candidates have immutable retry keys; PostgreSQL transaction locks and `SKIP LOCKED` prevent duplicate processing across workers. Related evidence joins an incident anchored on its first observation (default 30 minutes), rather than a wall-clock bucket. Retries update one case rather than adding strikes. Distinct-record measurements are capped samples, and grouped unique counts are conservative estimates, not a complete export ledger.

The worker starts with the API, drains every five seconds and retries persisted jobs after restart. Temporary enqueue failures use a bounded retry buffer with visible loss counters; committed jobs remain authoritative in PostgreSQL. Successful activity writes at most one small account heartbeat every five minutes, expiring after 24 hours. It does not create an event for every successful request. Request/concurrency capacity controls use Redis with a bounded local fallback and return temporary 429 responses without reputation strikes. Existing durable login/OTP protection remains separate.

## Warnings, restrictions and review

The deployment starts in mode **0: monitor only**. Mode **1** permits warnings. Mode **2** permits progressive temporary restrictions and reviewed escalation. Existing manual blocks remain effective in every mode.

The first eligible distinct incident can issue a warning. A further automatic warning requires acknowledgment of the preceding warning before the next incident began, for the same behavior rule. The second warning can briefly restrict catalogue activity; unrelated application features remain available. With the default limit of three, persistent escalation requires the new incident and every preceding warning incident to be administrator-confirmed, plus the acknowledgment/order conditions. Delayed queued observations cannot masquerade as activity after a warning. A heuristic alone never produces an indefinite block.

An administrator can confirm evidence and explicitly block immediately when warranted. Persistent state lives separately from telemetry. Protected access is checked against that state on every authenticated request, including new sessions; it does not depend on cached UI state. Unblock clears the persistent state immediately, with optional warning reset, a reason, reauthentication, confirmation and an audit entry. Resetting warnings alone does not lift a block. Retrying evidence that already caused a reviewed block cannot silently reblock the account after unblock.

Catalogue scope includes the shop-list and copy-list aliases that return product/pricing data. A multipart header cannot change that scope. Restrictions also remove protected list subscriptions after commit across Redis-connected Socket.IO replicas; new joins check effective catalogue access. Unrelated chat remains usable. Responses or events already in flight cannot be recalled.

Web and mobile users receive a notice, acknowledgment action and `support@paymi.co.uk` review link. Notices refresh every 60 seconds while active. Server denials include a clear restriction code immediately. Internal administrator notes are not exposed in user-facing notices.

## Admin interface and APIs

The existing page contains Overview, Threat Detection, Anti-Scraping, Blocked Accounts, Investigations, Account Security and Settings. Real grouped counts, 24-hour active-account heartbeats, daily incident trends, warning stages, bounded risk, measured transfer and detailed investigations replace volume-based alarms. Queries refresh every 15 seconds and through authenticated administrator Socket.IO events. Monitoring health exposes pending analysis, retries, losses, cleanup failures and last successful runs. Its runtime health describes the serving process; durable queue counts describe the shared database.

Investigations contain signals/weights, endpoint templates, response/authentication outcomes, associated incidents, decisions and administrator notes. Actions support investigation, legitimate/false-positive classification, confirmation, warning, block, resolve, notes, warning reset and unblock. Existing session revocation, temporary restrictions, scoped exceptions and chained audit controls remain available under advanced controls. False-positive classification removes that incident's warning contribution; a persistent block requires explicit unblock.

| Endpoint | Purpose |
|---|---|
| `GET /api/security/status` | Current authenticated account's notice/state |
| `POST /api/security/warnings/:id/acknowledge` | Acknowledge only the account's current warning |
| `GET /api/admin/security/overview` | Aggregated metrics, trends and worker health |
| `GET /api/admin/security/incidents` | Filtered, paginated case search |
| `GET /api/admin/security/incidents/:id` | Investigation, account history and retained evidence |
| `POST /api/admin/security/incidents/:id/actions` | Reviewed case decisions |
| `POST /api/admin/security/incidents/:id/reveal-ip` | Justified, audited address reveal |
| `GET /api/admin/security/blocked-accounts` | Searchable persistent blocks |
| `POST /api/admin/security/accounts/:subjectKey/unblock` | Restore protected access |
| `POST /api/admin/security/accounts/:subjectKey/reset-warnings` | Reset current warnings |

All admin APIs independently enforce the verified admin principal. Mutations require recent password reauthentication and server-validated input. Authentication incident metrics count grouped cases, not individual failed password entries. “Normal activity” is the count of active accounts without a current meaningful incident in that activity window, not a claim that all their actions are proven safe.

## Network privacy and retention

Client addresses come from Express's explicit trusted proxy chain. Configure `TRUSTED_PROXY_CIDRS` to actual controlled ingress addresses; do not use arbitrary client-supplied forwarding headers or infer hosting topology. IPv4, IPv6 and mapped IPv4 are normalized. Private, reserved, loopback and unavailable public addresses display **Unknown / Internal**. A trusted proxy without usable client forwarding data does not become the reported customer. Default views mask public addresses; a full address requires justified admin reauthentication and creates an audit entry. No automatic shared-IP account bans are introduced.

Ordinary events and detailed incident telemetry expire after **10 days**, independently of old saved policy. Read endpoints hide/scrub expired details immediately. Cleanup runs at startup and hourly, in batches of 500 and bounded iterations, with retryable failure reporting. Physical deletion can lag the exact expiry boundary until the next successful run; prolonged downtime/backlogs remain visible operationally. `npm run security:cleanup` performs an explicit maintenance run.

Expired inactive incidents are deleted. Active investigations/confirmed cases retain only a case/decision summary, while request statistics, endpoints, signals and evidence are scrubbed. Processed queue payloads are cleared immediately; expired unprocessed payloads are scrubbed and leave a temporary failure marker. Active blocks and their minimal reason/decision metadata do not expire. Unblock clears block metadata. Inactive warning-only account state is removed 30 days after warning expiry (or inactivity after reset). Close investigations once no longer needed so their expired summaries can be deleted.

Essential administrator records retain the existing append-only HMAC audit chain. There is no automatic audit-chain truncation: independently retained audit anchors and an operator-approved archive/retention process are still necessary. This is a separate lifecycle from ordinary telemetry; do not delete arbitrary audit rows and break verification.

## Files and validation

New backend services: `clientNetwork.js`, `securityDetection.js`, `securityCapacity.js`, `securityAnalysisWorker.js`, `securityIncidents.js`, `securityRetention.js`. Updated integration: security/auth/request/list middleware, security admin routes, `securityProtection.js`, realtime service and `src/realtime/socketServer.js`, service readiness/errors, `server.js`. New account routes: `securityAccountRoutes.js`. Schema and SQL: `prisma/schema.prisma`, `prisma/migrations/20261115120000_contextual_security_center/migration.sql`. Operations: `scripts/migrateContextualSecurity.js`, `scripts/securityMaintenance.js`, package scripts.

Admin: `src/pages/SecurityCenter.tsx`, `src/features/security/*`, authenticated shell integration in `src/App.tsx`, targeted `tsconfig.security.json`. Mobile: `src/features/security/account-security-notice.tsx` and authenticated layout. Tests cover legitimate bulk loads, barcode misses/retries, employees, shared offices, enumeration, access attacks, queue idempotency/restarts, warnings/acknowledgments, reviewed blocks, new sessions, manual unblock, tenant boundaries, retention, IP spoofing/masking, admin authorization and migration rollback/concurrency. Existing mail and mobile routing test fixtures were updated to isolate their transport/hook dependencies.

Final backend suite on 18 November: **437 passed, one skipped, zero failures** (438 tests). The final post-commit failure-path regression and startup-diagnostic rerun also passed (**3 tests**). A real two-instance Redis adapter test verified catalogue subscription eviction across replicas. Migration/readiness verification passed **5 tests**, including actual missing-table recovery. Mobile verification: **200 passed**, TypeScript passed. Admin final checks: **12 tests passed**, targeted TypeScript passed, production Vite build passed. The full admin TypeScript check still has **28 existing errors** in AddProduct, Chat and Shops; its existing large-bundle warning remains. Backend source syntax checks and repository whitespace checks passed.

[Startup smoke evidence](evidence/security/contextual-startup-2026-11-18.json) records a real `npm run dev` process against isolated local PostgreSQL/Redis: health/login/overview/incidents/account status 200, unauthenticated overview 401, monitor mode, ten-day retention and successful worker/cleanup. The migration was rehearsed on disposable PostgreSQL with read-only preview, apply, repeat apply, concurrent apply and rollback, including reproduction and repair of the real `42P01` startup failure. Subsequent configured-database evidence: [successful apply](evidence/security/contextual-migration-apply-2026-11-18.json), [independent read-only confirmation](evidence/security/contextual-migration-confirmation-2026-11-18.json), and [all service schemas ready](evidence/security/contextual-configured-readiness-2026-11-18.json). The applied SQL checksum matches the original preview and no old automatic catalogue restrictions needed lifting. A [configured-database startup smoke test](evidence/security/contextual-configured-startup-2026-11-18.json) reached HTTP 200 after worker readiness; local Redis was unavailable and the existing PostgreSQL fallback was used. The smoke listener was loopback-only, with mail and unrelated chat retention disabled, and was stopped after verification.

## Deployment and remaining limits

Use the targeted migration sequence above, then start the backend and deploy the admin build/mobile update. Retain existing database, Redis, JWT, independent audit-key, storage and origin configuration. Start in monitor mode; review representative staff/customer activity, false positives, backlog and actual production latency before enabling warnings. Enable progressive enforcement only after reviewed cases and working acknowledgment/support flows. The emergency monitor setting stops new automatic enforcement; it intentionally does not silently lift existing reviewed blocks.

No interactive browser or real-device QA was available in this session. Production traffic/load validation and hosted rollout remain outstanding. The checkout has a pre-existing Prisma CLI 6.2.1/client 6.4.1 mismatch; generation succeeds but emits a warning. Resolve it in the dependency release process.

Short observation windows are in process memory; durable incidents/state coordinate across replicas, but low-rate activity split across replicas/accounts can evade signal thresholds. A crash before enqueue commits can lose observations; queue failures/loss counters are observable, not a guarantee of lossless telemetry. Local capacity fallback is per process during Redis failure. The system does not claim to detect all token replay, account compromise, coordinated extraction or scripts that perfectly imitate permitted workflows. Historical behavior modelling, device attestation, MFA/refresh-token redesign and external pager integration are not introduced. Existing tenant permissions remain the primary data-access boundary.
