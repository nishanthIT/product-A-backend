# ShopControl price synchronization

Run from `product-A-backend`:

```sh
npm run sync:prices -- --all
```

This snapshots all valid, unique retail barcodes from `Product.barcode` and processes each barcode against **Dhamecha, United, Bestway, Booker, and Parfetts**, regardless of its existing supplier associations. It does not require a CSV. Barcode aliases with leading zeroes are grouped using the existing checksum-valid GTIN resolver. Ambiguous master-product matches and invalid/missing barcodes are counted and skipped. The API receives the original database barcode; canonical GTIN-14 is used for identity matching only.

## Commands

```sh
# All barcodes and all five suppliers (also the default without arguments)
npm run sync:prices -- --all

# All barcodes for one supplier
npm run sync:prices -- --all --supplier=united

# One existing database barcode across all five suppliers
npm run sync:prices -- --barcode=9322214007806

# One barcode and one supplier
npm run sync:prices -- --barcode=9322214007806 --supplier=united

# Read-only preview; still queries the real supplier API
npm run sync:prices -- --all --dry-run

# Resume completed work and retry outstanding/failed pairs
npm run sync:prices -- --all --resume

# Resume a preview or selected-supplier run with the same selection
npm run sync:prices -- --all --dry-run --resume
npm run sync:prices -- --all --supplier=united --resume

# Explicit supplier branch and workload controls
npm run sync:prices -- --supplier=dhamecha --branch=2
npm run sync:prices -- --all --batch-size=100 --concurrency=3
```

`--all` and `--barcode` are mutually exclusive. `--branch` requires exactly one supplier. No database products are created or deleted: “new products” in this workflow means new `ProductAtShop` supplier associations for existing masters. Products added to the master catalogue after the initial snapshot are included in the next new run.

## Configuration

The command reads the backend's existing, untracked `.env`, including `DATABASE_URL`. Configure an existing authorized ShopControl account with `SHOPCONTROL_USERNAME` and `SHOPCONTROL_PASSWORD`, or supply `SHOPCONTROL_COOKIE` / the exact `SHOPCONTROL_AUTHORIZATION` header. Authentication values are never included in reports or tracked source files. Account login follows ShopControl's normal `/login/` form and same-origin application redirect; the resulting session stays in memory and can refresh once after expiry. There is no authentication bypass.

The endpoint defaults to `https://shopcontrol.co.uk/tillpc/pricebook/api.php`. `SHOPCONTROL_API_URL` must be HTTPS without embedded credentials. Password login is restricted to `https://shopcontrol.co.uk`.

| Setting | Default |
|---|---|
| `SHOPCONTROL_DHAMECHA_BRANCH` | `2` (Barking) |
| `SHOPCONTROL_PARFETTS_BRANCH` | `2` (Aintree) |
| `SHOPCONTROL_UNITED_BRANCH`, `SHOPCONTROL_BESTWAY_BRANCH`, `SHOPCONTROL_BOOKER_BRANCH` | unset |
| `PRICE_SYNC_BATCH_SIZE` | `100` barcodes |
| `PRICE_SYNC_CONCURRENCY` | `3` workers; maximum `20` |
| `PRICE_SYNC_REQUEST_INTERVAL_MS` | `1000` ms minimum between product API request starts globally |
| `PRICE_SYNC_TIMEOUT_MS` | `20000` ms per request |
| `PRICE_SYNC_RETRIES` | `3` retries for temporary failures |
| `PRICE_SYNC_STATE_DIR` | `.price-sync` |

HTTP requests use one account-wide queue across all five suppliers, with at most one product request in flight. Database writes can still use the configured worker concurrency. The default minimum spacing is one second; response latency can make it slower. This is a conservative local setting, not a claim about ShopControl's published quota.

HTTP 429 honors `Retry-After` (seconds or HTTP date), including waits longer than a minute, and increases the minimum request spacing for the rest of the run. All suppliers share the cooldown. Progress reports explain the wait every 30 seconds during long cooldowns; Ctrl+C remains available. Cooldown deadlines and reduced request rates are journaled and restored by `--resume`, so restarting does not evade a server-requested wait. Temporary network and server failures receive bounded retries.

A real expired session refreshes once through normal sign-in. API cookie rotations are retained. Rate limits, access-denied responses, and generic HTML block pages do not trigger repeated logins. If login fails, access is blocked, or rate retries are exhausted, the command saves its checkpoint and stops scheduling new checks. Unattempted pairs remain pending, rather than being counted as thousands of failures. Fix the reported authentication/access issue or wait until the reported retry time before using `--resume`. Ordinary isolated supplier/product errors are still reported and the run continues.

The existing `20261114120000_supplier_scraping` migration supplies `SupplierCurrentPrice` and append-only `SupplierPriceHistory`. It has been applied to the configured database during this implementation. For another environment, preview and apply that existing migration before using the command:

```sh
npm run supplier-scraping:migrate
npm run supplier-scraping:migrate -- --apply
```

The sync itself never runs unrelated migrations. It checks that the required tables and exactly one WHOLESALE shop per selected supplier exist.

## Existing database relationships and preservation

- `Product` is the shared master; its name, barcode, RRP, image, and other master fields remain unchanged.
- `ProductAtShop` is unique by `shopId + productId`. Its base `price` is the total for `unitsPerPack`, which can already represent a case. Changing that unit basis would change existing shopping-list totals, so existing base pack quantities and IDs are preserved.
- New supplier associations have a quantity-one base price. Existing case bases receive an explicit quantity-one `PriceTier` for the supplier's unit cost. An existing base case is updated only when the API provides that exact quantity.
- `PriceTier` is unique by `productAtShopId + quantity`. ShopControl tiers carry `sourcePricing.quantityBasis = RETAIL_UNITS`. Quantity six and quantity twelve remain distinct. The existing API now exposes `quantityBasis`, `unitsIncluded`, and `unitPrice` for these tiers without changing the mobile scanning UI or legacy tier semantics.
- `SupplierCurrentPrice` retains independent supplier/branch/quantity observations. The first published ShopControl branch remains the compatibility projection; querying another branch records that branch separately and does not replace the published branch's prices.
- `SupplierPriceHistory` receives a row only when an existing positive purchase price changes. Its source reference contains product/shop IDs, supplier, branch, barcode, quantity, previous amount, new amount, run ID, and source. First observations and unchanged prices do not create history rows.
- Supplier names/SKUs, packaging, RSP, image, promotion text, prior-price evidence, stock, and observation time stay in supplier-specific `sourcePricing`. Known supplier stock availability can update `outOfStock`; store inventory counts and aisle/location fields are preserved. Unknown stock does not erase existing stock status.

Each barcode–supplier write is one transaction. Existing unique constraints plus transaction-scoped locks prevent duplicate associations and tiers. Prices, source metadata, history, and a recovery receipt commit together. Receipt replay preserves summary counts even if the process dies after commit but before saving its journal result. Successful completed runs remove their temporary receipts; interrupted runs retain them for recovery.

Active manual promotions, manual price overrides, newer observations, ambiguous legacy quantity bases, and incompatible packaging are preserved and reported as skips. A missing product or a failed API response never deletes data or overwrites valid prices. Existing historical evidence is not rewritten.

## Verified API behavior and limitations

An authorized sample for barcode `9322214007806` was fetched from all five suppliers on 18 November 2026:

| Supplier | Returned purchase prices | Handling |
|---|---|---|
| United | Unit £5.33; six-unit case £31.99 | Valid |
| Bestway | Unit £5.75; six-unit case £34.49 | Valid |
| Parfetts, branch 2 | Unit £5.50; six-unit case £32.99 | Valid |
| Dhamecha, branch 2 | Unit £6.79; alternate `price2_pence` £32.99 without quantity | Unit is valid; alternate price is retained as evidence and flagged, with no invented quantity tier |
| Booker | `pack = 6`, `units_per_case = 1`, and unit/case cost both £33.95 | Quarantined as `CONFLICTING_PACK_QUANTITY`; existing data is preserved |

Purchase amounts use `cost_pence` and `unit_cost_pence`, converted to GBP. `rsp_pence` is retail-price evidence, never a purchase price. Rounded unit costs are checked against the case total. Multiple explicitly quantified matching rows become separate tiers; conflicting totals for the same quantity are rejected. Promotion text and `was_pence` do not establish a verified regular price, date, or discount, so those are not fabricated.

The command processes all suppliers automatically, but it cannot safely fill prices or quantity tiers that the supplier API omits or contradicts. Those conditions appear in the report and event journal.

## Summary, logs, and resume

Terminal progress updates and the final per-supplier table show:

- Barcode and supplier-check totals; actual product API requests, including retries.
- Fetched/matched products, existing associations updated, associations whose prices are unchanged, and newly created associations.
- Unit prices updated, added, or unchanged; quantity prices updated, added, or unchanged.
- Actual price changes and history entries.
- Not found, skipped, failed, and authentication-blocked attempts, plus issue codes, remaining checks, and any pause reason.

“Fetched” includes exact matches rejected for invalid packaging, so it can exceed successfully saved records. “Updated” includes an existing association gaining a missing quantity tier. “Same” refers to unchanged prices; observation metadata may still refresh. Dry-run change counts are predictions, with zero database writes. `failedTaskAttempts` and `issueOccurrences` are cumulative diagnostics across actual attempts; final `failures` counts only unresolved pairs. Failures can occur during sign-in before a product API request, so attempted checks and product API requests can differ. “Barcodes checked” means every supplier has an outcome, including failures; `remainingSupplierChecks` includes failures that still need retrying. Old `SUPPLIER_AUTH_REQUIRED` entries created without making requests are replayed as pending and counted separately in `legacyDeferredEvents`.

Each run saves private local files under `.price-sync/<run-id>/`:

- `run.json`: selection, database identity hash, catalogue totals, and manifest hash.
- `barcodes.jsonl`: immutable barcode/product snapshot.
- `events.jsonl`: append-only request/outcome/cooldown log with supplier, barcode, counts, and sanitized reasons.
- `summary.json`: complete machine-readable report, including per-supplier counts.

Keep this directory to resume. The selection, database, branches, endpoint, and dry-run/apply mode must match; worker count and batch size may change. Completed pairs are skipped. Failed and interrupted pairs are retried. Ctrl+C stops new work, lets any in-flight transaction finish, and preserves progress. A process lock prevents simultaneous resumes of the same journal; an interrupted stale-lock recovery can leave `run.lock.recovery`, which must be inspected before manually removing it. Never remove a live process's lock.

Exit status is `0` for a completed scan (possibly with reported data-validation skips), `2` for unresolved supplier/database failures, `3` for an authentication/access/rate pause, `130` for interruption, or `1` for startup/configuration failure. A new command without `--resume` starts a fresh full refresh.

## Validation

```sh
npm run test:price-sync

# Isolated local PostgreSQL only; each run creates and removes its own test schema.
PRICE_SYNC_TEST_DATABASE_URL=postgresql://USER@127.0.0.1:PORT/price_sync_test \
  node --test tests/priceSyncStore.integration.mjs
```

Coverage includes all-five dispatch, original barcode querying, malformed/ambiguous data, case/unit semantics, branch isolation, request pacing/retries, authentication refresh, partial journal recovery, resumable failures, actual PostgreSQL transactions, concurrent duplicate prevention, changed-only history, preserved list/inventory fields, rollback, and lost-COMMIT recovery.

Implementation verification on 18 November 2026 passed 36 focused tests, 11 isolated PostgreSQL tests (with the Node host in Asia/Kolkata), and 32 existing barcode/supplier regression tests. Observation timestamps are bound as UTC ISO strings so a non-UTC host cannot shift Prisma's timezone-free columns.

The independent [database verification](evidence/price-sync-verification.json) confirms zero duplicate associations, zero duplicate quantity tiers, zero observation timestamp mismatches, and zero history rows for the unchanged sample.

The configured catalogue contained 67,531 master rows: 62,874 valid unique barcodes, 4,483 invalid/missing barcodes, and 87 ambiguous groups containing 174 rows. A full five-supplier run therefore plans 314,370 barcode–supplier checks. The user launched a full API run on 18 November. It returned 180 not-found results before authentication failed. The old runner incorrectly fabricated another 12,358 blocked outcomes without querying the API. The corrected runner preserves that journal and recovers those entries as pending when resuming; no product data was changed by those fabricated failures.

Live verification used `9322214007806`: a United-only dry run and write, an all-five dry run and write, then an all-five repeat. Across the initial writes, three missing supplier associations and four quantity tiers were added. The repeated run fetched five products, found four unchanged, skipped the inconsistent Booker result, made zero price changes, added zero history entries, and created no duplicate associations or tiers.

## Full-run recovery verification (18 November 2026)

The rate/authentication fix passed 48 focused tests and 32 existing barcode/supplier regression tests. Mocked tests verify a shared 120-second cooldown, HTTP-date `Retry-After`, cancellation, saved cooldown restoration, concurrent cookie refresh/rotation, exhausted retries, and legacy blocked-event recovery. Replaying the user's actual journal recovered 12,358 fabricated blocked outcomes as pending, preserving 180 not-found results and seven real authentication failures. The repaired full-run summary reports 314,190 remaining checks.

A live single-barcode dry run then stopped with `paused_auth` after one rejected sign-in, zero product API requests, and zero database writes. ShopControl's form explicitly returned “Wrong username or password.” No 429 response or `Retry-After` was observed in this diagnostic. The full run was kept stopped until valid authorized credentials were configured. See the [recovery verification](evidence/price-sync-recovery-2026-11-18.json).

After the credentials were corrected, an all-five-supplier dry run completed successfully at 18:20 UTC: five matches, four unchanged associations, one existing Booker packaging conflict skipped, and zero failures. The original full run was resumed at 18:20:26 UTC with `--all --resume`; it runs in the background and writes progress to `.price-sync/2026-11-18T17-46-31-790Z-65114e09-30e2-443a-b6db-cb3e1fd11b08/resume.log`. This confirms a successful restart, not completion of the full catalogue.
