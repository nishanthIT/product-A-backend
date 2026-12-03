# Supplier Scraping Management

Implemented 14–15 November 2026 for **Dhamecha** and **bestway**. The admin route is `/supplier-scraping` in `fornt-end-save`. Existing supplier IDs, products, pack configurations, inventory and list relationships are retained. On 18 November the existing supplier-scraping schema migration was applied to the configured database for [ShopControl price synchronization](price-synchronization.md). That command was verified on one barcode across all five suppliers; the original native scraper jobs and a full-catalogue synchronization have not been run as part of that verification.

## Account recovery and production diagnostics — 3 December 2026

The supplied production screenshots show separate setup failures, not evidence
that every supplier password is wrong. Dhamecha's old catch-all diagnostic
covered missing adb, missing Python launcher/collector and Python import
failures. It now reports the failed prerequisite individually with an error code
and a server repair action. A missing Android login instead instructs the admin
to sign in on the worker's Dhamecha app and select Croydon. This integration has
no supported web credential-entry route for Dhamecha.

Bestway's readiness and collection adapter previously read `BESTWAY_ACCOUNT_SCOPE`
only from the API/worker process environment, even though the Python scraper
loaded its own `.env`. The shared configuration loader now reads the scraper
`.env`, deployment environment, then managed account overrides, consistently in
readiness, login checks and actual collection. Empty deployment account fields
no longer hide populated `.env` values. Worker startup bypasses stale readiness
caches after an account correction.

Admins can now use **Account details → Save and retry collection** on Bestway
(email/password) and ActiveHub (username/password). The account label keeps
supplier pricing identities separate; a missing label is prefilled from the
retained job's checkpoint where available. An empty password field keeps the
saved password. Replacing credentials invalidates the old saved browser session
and verifies the submitted account. A failed verification reports **details
saved, collection not restarted**, with instructions for login, consent,
verification or missing dependencies. It does not falsely assert a wrong
password when the supplier only reports an incomplete login.

Saving resumes the same paused/interrupted/auth-required job after successful
verification, or queues a new job when none is resumable. Existing results stay
intact. Switching the login or account label is blocked until the old job is
stopped; the existing scope guards remain in collection checkpoints. Running or
still-leased jobs reject account updates. Database advisory session locks
serialize updates and Start/Resume across API processes. No credentials or
process stderr are returned in API responses or put in command-line arguments.

Deployment requirements:

- Deploy both the admin frontend and backend/worker changes. No database schema
  migration is needed for this change. The existing supplier migrations still
  apply to an installation that has never enabled this feature.
- Mount the same persistent private `SUPPLIER_SCRAPE_DATA_DIR` for API and worker,
  under the same restricted service identity. Managed settings are stored in
  `accounts/BESTWAY.json` and `accounts/COSTCUTTER.json` (0600 files, 0700 account
  directory, atomic writes). They override older environment passwords and must
  remain private and outside version control. The API never returns saved
  passwords, and the frontend does not persist them in browser storage.
- The API's existing preparation flow and the worker must have access to the
  supplier runtimes and saved sessions. Where directory layouts differ, set
  `BESTWAY_SCRAPER_DIR`, `COSTCUTTER_SCRAPER_DIR` and `DHAMECHA_SCRAPER_DIR` to their
  installed scraper roots on both processes. These are trusted deployment
  settings; the account form cannot change executable paths.
- Dhamecha still needs executable `.android-sdk/platform-tools/adb` and
  `scripts/golem-env`, readable `barcode_lookup.py`, working `frida` and
  `golem.frida_bridge` imports, and the existing authenticated Android device.
  A password update cannot install these production dependencies.
- These changes have not been deployed to production, and no supplier login,
  scrape, credential update or price synchronization was performed against live
  accounts during this task. Tests use temporary configuration and synthetic
  API/browser fixtures. A production operator must deploy the changes and repair
  whichever exact runtime prerequisite the updated diagnostic reports.

Validation and browser screenshots are recorded in
[`evidence/supplier-account-recovery-2026-12-03/validation.json`](evidence/supplier-account-recovery-2026-12-03/validation.json).

## Automatic ActiveHub import and row corrections — 21–22 November 2026

The synchronization failure was reproduced in a rolled-back real-database probe: the legacy `ProductAtShop_offerPriceSource_supported` check allowed only `DHAMECHA_CURRENT`, rejecting the shared `SUPPLIER_SYNC_CURRENT` projection. Additive migration `20261121090000_supplier_catalogue_sync` expands this check without changing existing prices, and adds correction audit/version fields and single-row synchronization selection. Apply it with `npm run supplier-scraping:migrate -- --catalogue-sync --apply` after the two earlier supplier migrations.

At the user's request, valid ActiveHub observations now create missing master products, supplier relationships and case packaging automatically on synchronization. A unique valid retail GTIN identifies the retail product; the first case factor is the number of saleable retail packs. `7 x 4s` is seven retail packs whose size is `4s`; `12 x 4 x 440ml` is twelve retail multipacks sized `4x440ml`. Independent case totals remain separate price configurations. Equal retail-count spellings such as `4s`, `4pk` and `4 rolls`, and explicit nested sizes such as `5x20g` versus a stored `5pk`, match under the same verified retail GTIN. Different counts and unsupported size changes remain blocked. Multiple new case quantities choose a deterministic base and add additional tiers, preserving existing base packs and stock/list links.

ActiveHub's 13,706 catalogue responses expose `innerBarcode` only. No outer/case barcode is fabricated from that retail barcode. Existing case barcodes are retained on their exact packaging. An explicitly corrected, valid outer barcode can populate an unbarcoded packaging configuration after ownership and quantity checks; it cannot overwrite another product's barcode or a conflicting case identity. The legacy product case barcode is filled only when exactly one case configuration exists.

Use **Needs attention** to show only remaining exceptions, then click a product title or its details action to see the original source, mismatches and existing database matches. The filter preserves global synchronization counts and survives saves, refreshes and polling. Editable fields are product name, retail barcode, case barcode, retail packs per case, retail size and case price (plus Dhamecha original price). Corrections are versioned and audited separately from the immutable source. Save revalidates matching; `Synchronize this product` queues only that observation. Already synchronized observations remain immutable. The failed-sync UI reload loop was removed, so failure no longer repeatedly disables every review control.

Synchronization validates bounded batches against locked master/current records and then writes sets of products, packages, prices and history together. This replaces per-product network round trips. Replays remain idempotent, manual price fingerprints remain authoritative, and source/quantity conflicts remain editable rather than being silently guessed. Idle and checked-out database connection errors are handled without crashing the API/worker. Recognized transport outages retain the approved running snapshot and retry remaining rows on the next worker cycle; constraint and validation conflicts still stop with an actionable error.

Live publication completed on 22 November: **13,308 observations synchronized**, covering **13,168 supplier products**, **6,811 new master products**, **9,334 new case configurations** and **139 additional quantity tiers**. One repeated supplier listing records a second observation of the same price, so there are 13,307 distinct current price configurations. All 28 cache publication events completed. Checks found zero price-projection mismatches, case-quantity mismatches, duplicate history keys or missing history observations; all ActiveHub original prices remain unknown. The Baker Street example now uses seven four-bun retail packs at £10.79 and retains its existing case barcode `5027952005971`. See [live import verification](evidence/activehub-import-verification-2026-11-22.json).

The remaining **398 observations** contain 174 missing/invalid retail GTINs, 183 incompatible master/source sizes, 39 ambiguous product identities and two conflicting invoice prices. They are available through **Needs attention**. No barcodes were fabricated to force a match: 127 source values have 11 digits, but adding a zero can point to an unrelated existing master, so those remain explicit source-data issues.

Validation: 69 supplier unit/runtime/route/connection tests, 20 planner tests, 11 disposable-PostgreSQL integration tests and three Chromium workflows pass, including the row editor and single-observation sync. The database fixture now includes the legacy price-source check and verifies the additive migration; new tests cover automatic master/case creation, nested quantities, immutable source edits and exact single-row selection. Admin build passes with the existing bundle-size warning.

## ActiveHub and live review — 20 November 2026

ActiveHub uses the existing **ActiveHub_CostCutter (Online)** shop (`cmvcjmo96000ddgowr3g6avtl`, worker key `COSTCUTTER`). Its new catalogue collector discovers Product Range categories through the normal website controls, with no input barcode list. Login renewal uses the normal sign-in form once, then verifies a successful store-scoped product response containing invoice costs; a visible application shell is insufficient. Credentials stay in `scraped_data/Activehub/.env` (0600, ignored), with `COSTCUTTER_USERNAME`, `COSTCUTTER_PASSWORD` and a stable nonsecret `COSTCUTTER_ACCOUNT_SCOPE`. The saved session remains private. Routine dashboard polling does not log in.

The live sign-in succeeded and traversed **all 55 categories**, collecting **13,706 product/pack observations** with no result caps. The final review contains **3,605 eligible new ActiveHub supplier links** and **10,101 rows needing product or packaging review**; no supplier prices were published. See [complete catalogue verification](evidence/activehub-catalogue-verification-2026-11-20.json). Each completed category is atomically checkpointed; overlapping products are deduplicated without inventing new observation times. Changed invoice prices remain conflicting evidence. Capped categories are reported as partial coverage. Pause/Resume retain the original category manifest and account/store scope. `cost` is the displayed case invoice total; rebate cost and RSP remain evidence, and original price remains unknown. An inner barcode, exact case count and retail size are required for matching. See [live review evidence](evidence/activehub-live-review-2026-11-20.json).

All three suppliers now stage saved observations while their child scraper continues. Scraping status and synchronization status are separate. Opening review creates a fixed snapshot; later results appear as pending until the administrator explicitly includes them. Confirmation approves that snapshot token only. Repeated confirmation is idempotent, refresh is prohibited during synchronization, and conflicts retain committed batches with a separate synchronization error. A subsequent review can merge additional results while the same scraper remains running. Old interrupted checkpoints are staged without resuming scraping: 288 retained Dhamecha observations and 365 Bestway observations were recovered for review. Dhamecha has 71 eligible observations, including 34 additional quantity tiers; Bestway has 141 eligible observations. These remain staged until an administrator confirms synchronization.

Synchronization and review use separate transaction advisory locks so lengthy matching or price writes do not hold the scraper's job lease row. Bounded bulk staging and matching avoid per-record network calls during review. Matching reads omit raw source copies and unrelated master image/source-reference fields; immutable source evidence remains stored separately. Tests hold a real price lock during a merge and verify that heartbeat and staging continue. Existing master identity, barcode and package checks are repeated before each write, with price fingerprints protecting manual edits. New quantity tiers carry explicit retail-unit quantity semantics, do not change the base pack, and cannot replace a legacy tier with an incompatible quantity basis. Dhamecha's alternate amounts still lack verified quantity thresholds and are retained as evidence; separate, verified Bestway pack rows can update or add tiers.

The additive migration `20261120090000_supplier_live_review` adds Costcutter support, separate synchronization state and review snapshot indexing. It was applied to the configured database with **zero supplier price writes**. Apply it after the original supplier migration on other installations:

```sh
npm run supplier-scraping:migrate -- --live-review
npm run supplier-scraping:migrate -- --live-review --apply
node node_modules/prisma/build/index.js generate
```

The 55-test backend supplier suite, 20 planner tests, nine real PostgreSQL integration tests, both Chromium supplier workflows and admin production build pass. The browser checks cover an empty live review, discovery of unmatched products, frozen confirmation, two partial merges, added supplier links, additional quantities and active scrape controls. These tests use isolated fixtures/disposable PostgreSQL for price publication; live supplier prices were not published by verification.

## Dhamecha Start repair — 19 November 2026

The disabled Start button reflected a stopped Android device, while the API also had no scraping worker attached. Dhamecha Start now prepares the existing saved emulator and opens the installed app through its real launcher. It checks the login, Croydon depot and main product screen before queuing. Missing login, depot or dependencies produce a persistent message on the supplier card, with retry available. Existing jobs must be resumed or stopped; duplicate starts cannot disturb their supplier session.

Local backend startup now supervises a separate worker and restarts it after an unexpected exit. The PostgreSQL pool uses the same three-second address-attempt timeout as the existing price-sync runner, fixing connection failures on the configured remote database. The app was updated from 1.4.86 to 1.4.96 with its signing certificate retained, and login succeeded using credentials provided for this task. Credentials were not added to source or dashboard configuration.

The real app lookup returned barcode `5010511482313`, regular £8.49, current £7.99, verified pack `12 × 120g`. A full catalogue run and price publication are separate from this bounded startup verification. See [current verification evidence](evidence/dhamecha-start-verification-2026-11-19.json).

## Bestway Start repair — 19 November 2026

Bestway was disabled because the stable account scope was missing; its saved session was also expired. The local account scope is now configured and existing login credentials were moved out of the scraper into its private `.env` (mode 0600). Start remains clickable when prerequisites need attention and shows persistent, supplier-specific errors. Start and Resume run the existing scraper's `--check-session` flow under its normal session lock; it verifies visible account prices and may refresh login once before queuing. Polling only checks local configuration/dependencies. Failed checks do not create empty jobs, and duplicate Start cannot reauthenticate over an active job.

The live account check passed at depot 810, followed by a bounded lookup of SKU `788117-1`, GTIN `7622201694777`, Philadelphia Garlic & Herbs 165g, pack `165g × 1`, displayed price £1.95. The regular/original price remains null. Direct product runs now perform their initial login check on a listing page, whose wholesale-price markup differs from a product page. Full catalogue jobs still traverse all configured categories; their checkpoints preserve depot, fulfilment, account label and saved observations. See [Bestway verification evidence](evidence/bestway-start-verification-2026-11-19.json).

## Mappings and evidence

- Dhamecha: `original_price_1` is regular; `product_price` is supplier current. Alternate price tiers remain evidence. An explicit source promotion flag plus a reduction supplies a promotion amount; missing dates remain unknown.
- Bestway: the user explicitly chose **“Keep importing the displayed price; leave the original price unknown.”** `wholesale_price` is current/effective; regular and an independently unverified promotion amount remain null. Raw labels, amounts, VAT, depot and account context remain in staging/promotion metadata. RSP/POR never become wholesale fallbacks.
- All **134 Dhamecha + 650 Bestway** previously accepted configurations were rechecked against their exact source rows and historical database snapshots with **zero mismatches**. These are historical checks, not a live database claim. See [verification artifact](../../docs/supplier-historical-verification-2026-11-14.json), [analysis](../../docs/supplier-scraping-analysis-2026-11-14.md), [database investigation](../../docs/supplier-database-analysis.md), and [design](../../docs/supplier-scraping-design-2026-11-14.md).
- One authenticated live Bestway probe succeeded on 14 November (18:23:53 UTC): SKU `788117-1`, GTIN `7622201694777`, Philadelphia Garlic & Herbs Soft Cream Cheese 165g, `165g × 1`, displayed price **£1.95**, original unknown, no promotion text and no normalization errors. This was a deliberately bounded one-product probe, not a full catalogue scrape or price update. The script correctly reported partial completion at its configured limit.

## What is implemented

The admin page has three supplier cards (Dhamecha, bestway and ActiveHub_CostCutter (Online)) with independent Start, Pause, Resume, Stop, live counters/logs, review and explicit synchronization confirmation. Review is paginated and shows pack basis, known regular/promotion/current amounts, previous price, change and blocked-match reasons. Unknown totals and ETA remain labelled as unavailable until measured. Dhamecha ETA can be estimated after enough work; Bestway's global total stays unknown while category discovery is incomplete.

The worker runs separately from the browser and API request lifetime. PostgreSQL leases and generation checks prevent concurrent ownership. Existing scraper checkpoints carry their durable queue/barcode progress. A pause is acknowledged after the child exits and persists its checkpoint. An IPC child supervisor requests a graceful checkpoint if the worker process disappears. Expired leases become resumable interruptions. Stop after an interruption finalizes the retained checkpoint into staging before review. Partial runs are labelled explicitly and require review.

The migration adds:

- `SupplierScrapeJob`, `SupplierScrapeLog`, `SupplierScrapeRecord` for durable controls, bounded log retrieval and immutable source observations.
- `SupplierCurrentPrice`, indexed by supplier/product and exact base/case configuration with pricing context.
- `SupplierPriceHistory`, with database-enforced append-only behavior and a unique job/source/configuration key. First sync records the previous legacy value as a baseline; a new scrape at an unchanged price is still a new observation. Replaying the same batch creates no duplicate history.
- Versioned `SupplierPromotion` metadata preserving unknown conditions without flattening bundles into single-product prices.
- `SupplierPriceOutbox` for retryable cache invalidation and customer pricing revisions.

Reviewed synchronization updates verified supplier/pack records in transactions of up to 500 observations. Additional quantity tiers preserve the existing base pack. ActiveHub automatically creates missing products, supplier relationships and case packaging when the retail GTIN, quantity and price are verified, as requested on 21 November. Existing master titles, RRPs, stock and list relationships are preserved. It rechecks identity, packaging and expected price fingerprints. Conflicts stop remaining batches; refresh matching replans only unsynchronized rows, preserving committed history. Invalid or ambiguous identities and contradictory size or price evidence remain editable in the row details. Different published account/depot contexts require explicit configuration review.

The normalized current record and existing comparison projection are written together. Shop & Compare, scanning and list totals use the shared current selector without loading history. Case tiers remain separate. Bestway's unknown original stays unknown, including case scans. Manual price writes update the normalized current record/history and observation timestamp through a database trigger; older staged observations cannot overwrite them after a refreshed review.

Verified promotion deadlines are checked in the current selector and processed by the expiry worker, preserving campaign history. Neither current supplier source proves complete campaign dates/conditions, so their undated observed prices have **no invented expiry**. A fresh source observation supplies the next current price. Mixed-product bundles are excluded from standalone single-product bargain calculations; their full conditions remain separate.

The outbox invalidates shop-product/filter and affected list-detail caches. The mobile app polls a lightweight authenticated pricing revision every 15 seconds while active, invalidates price-bearing queries on changes/reconnect, and periodically refreshes an open comparison. Offline clients refresh on reconnection. The local identity cache continues to exclude prices.

## Worker setup and deployment

The API and worker must use the same database and persistent scraper directory/filesystem. Keep the existing supplier folders installed alongside `product-A-backend`. The migration does not change prices. The worker collects staged results and processes already confirmed synchronization jobs, pending cache events and verified promotion expiries.

1. Configure the usual backend `DATABASE_URL`. On the worker, install the existing supplier Python/browser dependencies. Bestway's existing packages are for Python 3.13; the local generic Python link pointed at another version. A local `.venv/bin/python313` link was added, and the adapter prefers it. `BESTWAY_PYTHON` can specify the interpreter on another host.
2. Set **`BESTWAY_ACCOUNT_SCOPE`** to an immutable nonsecret label identifying the actual login, for example `bestway-primary-account`. Change this label if the login changes. The job saves it, prevents resume under a different label, and includes it in published pricing context. Login updates may now be entered through the admin-only Account details flow described above; saved secrets remain in private server configuration and are never returned to the dashboard. The label is a configured identity assertion; the adapter does not independently prove which human account owns an opaque session.
3. For Dhamecha, retain the authenticated Android app and Golem environment at Croydon (depot 4). `DHAMECHA_DEVICE_SERIAL` defaults to `emulator-5554`; `DHAMECHA_AVD` defaults to the existing `golem_dhamecha-analysis`. Start boots that saved AVD when needed, preserving userdata rather than rewinding snapshots. A desktop window opens when a display is available; set `DHAMECHA_EMULATOR_HEADLESS=true` for a headless worker. An external device must already be connected. Login and location renewal happen in the existing supplier environment. Per-job inputs use validated barcodes from existing supplier relationships; the old mixed-text `barcode.txt` is not reused.
4. Optionally set `SUPPLIER_SCRAPE_DATA_DIR` to a persistent private directory. Default: `product-A-backend/.private-supplier-scrapes` (ignored by Git). Keep checkpoint files and original barcode manifests across worker restarts.
5. Review/apply the additive migration in the intended environment, then generate the Prisma client. During local development, `npm run dev` starts the worker automatically. Explicit `SUPPLIER_SCRAPING_WORKER_ENABLED=false` disables supervision. Production requires either `SUPPLIER_SCRAPING_WORKER_ENABLED=true` on the API or a separately supervised worker:

```sh
# From product-A-backend; first command only reports the migration state.
npm run supplier-scraping:migrate
npm run supplier-scraping:migrate -- --apply
node node_modules/prisma/build/index.js generate
npm run supplier-scraping:worker
```

The migration runner validates its checksum/ledger, uses a transaction and does not backfill or update production prices. Use this migration rather than `prisma db push`: partial/expression indexes, checks and triggers are SQL-managed. The schema includes the new entities and relations.

In the dashboard, start a supplier and review already collected results at any point, including while it runs. Use “Include new results / refresh matching” to capture additional rows, then explicitly confirm the eligible observations. Scraping never automatically syncs. Stale source records, ambiguous GTINs, conflicting pack expressions and protected manual offers stay in review. Valid new ActiveHub products and case configurations are included automatically. Open a row to correct source fields and synchronize it individually.

## Verification and limits

New tests cover actual stored supplier observations, unknown Bestway original, exact Dhamecha tiers, immutable inputs, truncated-journal recovery, state transitions, stale/manual protection, transaction rollback, baseline/history preservation, retry deduplication, concurrent claims, actual child-process pause/resume, stopped-checkpoint finalization, verified expiry, HTTP admin authorization and exact review-token enforcement. The integration suite uses an empty disposable local PostgreSQL database and refuses nonlocal/non-test URLs. Its migration check confirms dry-run performs no schema writes and apply is idempotent.

The Chromium workflow test exercises unavailable Dhamecha and Bestway Start, persistent login errors across background polling, successful retries, duplicate-start prevention, live logs, both supplier cards, null original presentation, confirmation before sync, the actual API request shape, staff route restrictions and browser errors using local UI fixtures. Runtime and HTTP tests cover preparation, missing login/depot, app-screen readiness, admin access and checkpoint-preserving resume. Bestway Python tests verify login checks never collect products, direct-product preflight, single refresh attempts, bounded connection failures and depot mismatch rejection. Backend persistence is separately exercised against real PostgreSQL; the fixture test is not presented as a deployed live-database browser check.

Validation commands:

```sh
# Backend
npm run test:supplier-scraping
../scraped_data/bestway/.venv/bin/python313 tests/bestway_scraper_test.py
node --test tests/supplierPricePlan.test.js
SUPPLIER_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/EMPTY_test \
  node --test tests/supplierScraping.integration.mjs
node node_modules/prisma/build/index.js validate

# Admin, with Vite running at the test origin and configured to its /api path
PAYMI_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
  node tests/supplier-scraping.e2e.mjs
npm run build

# Mobile
node --import ./scripts/register-ts-hook.mjs --test --test-isolation=none tests/supplier-comparison.test.mjs
node node_modules/typescript/bin/tsc --noEmit
```

The admin production build passes. The earlier full admin typecheck reported unrelated errors in `AddProduct.tsx`, `Chat.tsx` and `Shops.tsx`; no errors remained in the scraping page. Mobile typechecking and Prisma validation passed in the original implementation. The supplier-specific sections above distinguish the earlier bounded startup checks from the full ActiveHub catalogue scrape and subsequent publication. These local checks do not imply a production hosting deployment. Existing unrelated working-tree changes were preserved.
