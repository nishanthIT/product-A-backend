# Local-first backend rollout and verification

## Reported barcode and cache progress — 27 November 2026

The configured database contains `5000166014793` (Pedigree Adult Wet Dog Food Original In Loaf Can — 400 g). The current identity controller resolves the original EAN, padded GTIN and case barcode. Barcode misses now include `code: "PRODUCT_NOT_FOUND"`; mobile no longer interprets a route/proxy 404 or malformed success response as permission to submit a new product. The original scanned barcode is preserved in remote requests, with normalized aliases used only for local indexing and deduplication.

`GET /api/catalog/status` returns `{ totalProducts, serverTime }` for the Profile cache inspector. It shares catalog authentication/authorization and pending-product visibility with `/catalog/sync`, returns `Cache-Control: no-store`, and exposes no product payloads or prices. This count is requested on demand in the inspector, not during startup, every scan, or every download page. No schema migration is required for this endpoint. The device inspector reads saved counts and searchable/paginated names from its actual local database and resumes the existing incremental feed.

Validation: 18 authenticated integration tests pass, including the exact EAN/GTIN, account-scoped progress counts, pricing independence, shared lists and replay/conflict safety. The read-only live-controller → mobile SQLite → reopened offline check is recorded in `evidence/barcode-cache-verification-2026-11-27.json`. Run it with `node --import ../paymi_v2/scripts/register-ts-hook.mjs scripts/verifyBarcodeCache.mjs 5000166014793`. Its 3.821-second controller timing excludes HTTP authentication and its 0.236-ms offline P95 is a host result, not phone performance.

The local development backend was restarted with the changes. The public barcode route returned 401 unauthenticated while `/api/catalog/status` returned 404; deploy this backend before the matching mobile release. These follow-up checks made no changes to existing production records.

The source implements `/api/catalog/sync`, `/api/catalog/usage`, admin unused-product cleanup, and `/api/lists/sync/operations`. On 2026-11-24, an unauthenticated read-only probe of the configured `https://backend.h7tex.com/api/catalog/sync` returned **404 / Cannot GET**. The checked deployment did not expose the new route. See `docs/evidence/catalog-route-deployment-2026-11-24.json`. No production data was modified during implementation or testing.

## Deployment order

1. Back up the target database through the existing deployment process.
2. Run `npm run check:local-first` and `npm run migrate:local-first -- --dry-run`. With database rollout authorization, run `npm run migrate:local-first -- --apply`, then repeat the readiness check. The runner installs only `20261113100000_product_barcode_lookup_index`, `20261122120000_local_first_catalog`, and `20261122120000_local_list_sync`, in one transaction with checksum validation, a 5-second lock timeout, and migration receipts. These depend on the current product, supplier-pricing, and list schema. A Prisma `db push` alone does **not** install the change-feed triggers, usage tracking, deletion guard, or initial catalogue seed. A lost COMMIT acknowledgement requires inspecting the ledger before retrying.
3. Generate the Prisma client from the current schema and deploy this backend source. Keep the existing authentication, catalogue restrictions, supermarket scope, subscriptions, and Socket.IO setup.
4. Verify that an unauthenticated catalog request returns 401, then that an authorized request returns a page of changes. Iterate `nextCursor` until `hasMore` is false and verify a subsequent request returns no changes. Deploy the matching mobile build after this succeeds.

Do not remove the tombstones or list receipts during rollback. Old server instances that predate protected deletion must not remain behind the same load balancer: their legacy handler deletes list/report references before deleting products. Run schema deployment through the established release process; none of these instructions authorize automatic production execution.

## Contracts and invariants

- `GET /api/catalog/sync?cursor=0&limit=250` returns `{changes:[{productId,version,deleted,product?}],nextCursor,hasMore,visibility,serverTime}`. Limit is 1–500. Revisions travel as decimal strings but are sorted as PostgreSQL **bigints**, never lexicographically. Pages hydrate metadata and pricing in one repeatable-read snapshot.
- A transactional revision counter and statement write gate serialize catalog writers before product row locks. Reads and usage writes do not acquire this gate. Product/packaging/supplier-price/tier/shop/bundle triggers cover ORM and raw SQL writers. Compact state retains one row per product identity and permanent deletion tombstones.
- Persist each page and its cursor atomically. Keep user/permission scope isolated. Send the previous `visibility` on follow-up requests; a changed visibility returns 409 `CATALOG_RESET_REQUIRED`. Reset the local scope before restarting at cursor 0. A cursor newer than the database also returns this reset response.
- Product responses contain public identity, URL image metadata, all packaging, wholesale supplier prices, `priceTiers` (including empty arrays), validity inputs and bundle metadata. Internal supplier provenance and `Product.productUrl` are excluded. `priceInput.promotion` preserves imported current-price offer presentation.
- Barcode and product-ID lookups additionally return top-level `catalogProduct` for canonical caching. Existing `data` remains the scan-specific presentation. A case scan can change `data.shops[].price`; it must not overwrite the unit/base price in a durable cache. `catalogProduct` omits unhydrated `bundles` rather than claiming there are no bundles.
- The mobile client requests `projection=identity` for sync, scans and search. This excludes RRP and supplier pricing, retaining product fields, packaging/barcode aliases and image URLs. Cached results require no server call; comparison/pricing remains an explicit backend request. Identity barcode resolution uses one indexed candidate/hydration query and never joins pricing tables.
- `POST /api/catalog/usage {productIds}` accepts 1–500 IDs. Writes coalesce to at most once per product/hour; list changes also record usage. Legacy products begin their conservative observation period when migration is installed. There is no evidence of historical disuse before that date.
- Admin-only unused-product routes recheck the cutoff and all business/history references under locks before deleting. List items, price reports, promotional history, activity, expiry, waste, inventory and supplier-price history are protected. The old individual delete route uses the same protection service.
- List replay commits the existing handler and an owner/supermarket-scoped idempotency receipt in one serializable transaction. Retries return the original mapping and fresh accessible snapshots; quantity conflicts roll back without storing a receipt. Sockets broadcast after commit.

## Reproducible local tests

Use a disposable local PostgreSQL database whose name contains `test`. Integration scripts reject other targets. `test:local-first:http` resets its test schema; never point it at a database you need to retain.

```sh
TEST_DATABASE_URL=postgresql://n1sh@127.0.0.1:55439/paymi_lists_test npm run test:local-first:http
TEST_DATABASE_URL=postgresql://n1sh@127.0.0.1:55439/paymi_catalog_test npm run test:catalog-sync
```

The catalogue test assumes the current base schema is installed and applies the additive catalog SQL itself. It checks complete paging, raw-SQL updates, public pricing serialization, pending-product visibility, concurrent commit order, usage cutoffs, protected records, tombstones and identity resurrection. HTTP tests exercise actual authentication, create/add retry deduplication, explicit purchased-state replay, two-device quantity conflict rollback, supermarket isolation, canonical case-vs-unit pricing, and permissions. These are local server/database measurements, not physical-device startup benchmarks.

## 2026-11-27 product failure investigation

The local development backend was restarted with the fixes and both catalog/search routes respond with the expected 401 without credentials. The production catalog probe returned HTTP 403 (`error code: 1010`), so it did not verify the deployed route or an authenticated lookup. Android, iOS and web exports completed; a physical iPhone scan still needs verification after database rollout and app reload.

The initial read-only preflight found all five local-first tables, the sync triggers and several indexes missing, including `Product_caseBarcode_idx`. After explicit user authorization, all three targeted migrations committed on 2026-11-27. A private full database backup and schema snapshot were taken first; the custom-format backup was successfully read with `pg_restore --file=/dev/null`. See `evidence/local-first-migration-apply-2026-11-27.json` and `evidence/local-first-ready-2026-11-27.json`. All tables/indexes/functions/triggers now pass readiness; all 74,349 products have version and usage rows. Before/after counts match: 74,349 products, 14,474 packaging rows, 27,158 supplier rows, 101 lists, and 3,418 list items.

The previous 7-second mobile deadline was shorter than the measured remote database path (public security 3.697s, principal resolution 4.509s, authenticated security 1.646s, barcode queries 4.116s, measured separately with read-only queries). Product misses now have a finite 30-second total request budget and search does not automatically repeat failures. This allows a slow first response to populate the local cache; it is not a claim that a first remote lookup is instant. Authentication/product services share the pool warmed by startup readiness, and independent security reads run together without caching permission decisions.

For one existing barcode, the previous identity query measured 5.908s cold / 3.698s repeat; the single-query replacement measured 2.045s / 1.530s. These are database-stage timings on the current network, excluding authentication, device and UI latency; see `evidence/product-query-timings-2026-11-27.json`.

NetInfo's public-internet result no longer disables requests to a reachable LAN API. Actual disconnection still serves local products and suppresses misses. Background sync uses 250 identity records per page and its own bounded account/session allowance. It retains IP, authorization, restriction and concurrency checks, while reserving foreground capacity where concurrency is greater than one. Tests reproduce download quota exhaustion without blocking scans/search, missing deletion guards, and migration rollback/replay.

## Native cache repair and deployment status

The iOS Expo SQLite driver binds text with a NUL-terminated length (`-1`), whereas Android binds an explicit UTF-8 byte length. Old catalog metadata keys used an embedded NUL, so iOS stored `visibility` and `complete` under the ordinary cursor key. The first page could replace a numeric cursor with `approved`/`all`, stopping the next request. Native catalog schema v3 moves visibility/completion to a separate table, removes the old cursor metadata once, and resumes from cursor zero while preserving downloaded identities, indexes, usage and tombstones. Both platforms use the repaired schema; tests emulate each driver's binding behavior and cover upgrade, paging, reopen and permission changes.

The connected Expo iPhone advanced request cursors through 8,250 after the repair. The client reads each cursor from SQLite and sends the next request only after committing the previous page, so this verifies persisted progress, not merely server responses. See `evidence/iphone-catalog-progress-2026-11-27.json`. The full catalog was not observed completing, and direct Hermes diagnostics were unavailable. Downloads pause when the app is closed/backgrounded and resume when it is foregrounded; this is not an OS background-task implementation.

The live read-only catalog service also supplied two 250-product identity pages to the application's actual SQLite store in host verification. Reopening that database offline returned the saved product on 20 scans with zero remote calls, and local search succeeded. See `evidence/catalog-delivery-2026-11-27.json`; its timing is a host measurement, not phone performance. No images or pricing were included. An optional `PAYMI_CATALOG_DIAGNOSTICS=1` backend log records only cursor/count/projection to verify pagination; keep this off for routine production operation.

The final source passes 264 mobile tests, TypeScript/targeted lint, and iOS/Android/web exports. Production `GET /api/catalog/sync` still returned 404 after database migration: deploy the updated backend first, confirm the route returns 401 without authentication and valid identity pages for an authorized session, then release the matching mobile build. Do not release only the mobile change against the old backend. A full catalog download and airplane-mode scan on physical Android remain unverified.
