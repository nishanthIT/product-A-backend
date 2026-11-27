# Catalogue cleanup — 14 November 2026

See [the data report](../../data_product/cleaning/run-2026-11-14/summary.md) for committed counts, result CSVs, evidence, constraints, and remaining work.

New operation scripts:

- `scripts/prepareCatalogueCleanup.py`: reads a fresh full Product/packaging/relationship snapshot and local barcode-linked sources; writes a deterministic proposal and CSVs. No database writes.
- `scripts/applyCatalogueCleanup.js`: checks source/snapshot hashes and live identity/size state, validates the plan, and defaults to a read-only dry-run. `--apply` uses one transaction, saved before-values, exact row-count checks and preservation fingerprints. Changed plans/snapshots are rejected. Only the seven selected, unreferenced invalid test fixtures were deleted in this run.

The live database connection explicitly uses IPv4 with TLS hostname validation; the host's automatic address selection failed during the initial audit. No credentials or connection strings are embedded in code/reports.

Tests run:

```sh
python3 -m unittest discover -s tests -p catalogue_cleanup_test.py -v
CLEANUP_TEST_DATABASE_URL=postgresql://cleanup_test_user@127.0.0.1:55439/postgres node --test tests/catalogueCleanup.integration.mjs
```

The second command requires a newly initialized, isolated PostgreSQL cluster on port 55439 with role `cleanup_test_user`; the test creates its own minimal tables and the real packaging constraints. It is intentionally excluded from the app's default test glob. The temporary cluster used in this session was stopped after validation.

For a future plan, obtain a fresh live read-only snapshot including `products`, `packaging`, `refsByProduct`, then use new output/report paths:

```sh
python3 scripts/prepareCatalogueCleanup.py --snapshot reports/catalogue-cleanup/FRESH-SNAPSHOT.json --output ../data_product/cleaning/NEXT-RUN
node scripts/applyCatalogueCleanup.js --plan ../data_product/cleaning/NEXT-RUN/plan.json --report reports/catalogue-cleanup/NEXT-DRY-RUN.json
```

Review its CSVs and source issues before an authorized apply. The original source files, prior barcode comparison, existing application changes and deployment configuration were preserved. No backend/mobile deployment was performed.
