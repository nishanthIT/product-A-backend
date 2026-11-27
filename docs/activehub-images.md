# ActiveHub product image download

`scripts/downloadActivehubImages.js` downloads images for products created by a specified ActiveHub scrape job. It selects distinct products from synchronized observations marked `createProduct`, then reads the supplier image URLs saved with those observations. It does not update database records.

Run from `product-A-backend`:

```sh
# Inspect the selection without downloading.
node scripts/downloadActivehubImages.js \
  --job 1e7c4158-a1f3-421f-842e-fe3d09348d74 --dry-run

# Download all available images for those new products.
node scripts/downloadActivehubImages.js \
  --job 1e7c4158-a1f3-421f-842e-fe3d09348d74

# Resume from the saved manifest without querying the database again.
node scripts/downloadActivehubImages.js \
  --manifest .private-supplier-scrapes/images/1e7c4158-a1f3-421f-842e-fe3d09348d74/manifest.json
```

Files are saved in the backend's `images/` folder, for example `images/0024000024675.jpg`. Leading zeros are retained. `--output DIRECTORY` chooses another location; `--limit 20` runs a small sample, and `--concurrency 4` controls simultaneous requests (1–8).

The supplier's `MOBILE` image is preferred over its `60x60` thumbnail. These are the actual URLs retained in the catalogue; no larger URLs are invented. PNG/WebP images are decoded, flattened onto white and converted into genuine JPEGs. Images are published atomically, and existing valid JPEGs are checked and preserved on reruns. Invalid existing files are reported without being overwritten.

Requests have size and time limits, bounded retries and fallback source URLs. Only the supplier's observed CloudFront image host is accepted; null placeholders, HTML responses and invalid barcode filenames are excluded. The report is checkpointed after every 100 processed products, so completed files survive an interruption.

The private job folder contains `manifest.json` (selected products and source URLs), `report.json` (per-product outcome, dimensions, filename and errors), and `unavailable-images.csv` (products still missing a usable image). `no_source_image` means the catalogue did not provide an actual image. Failed downloads are retried on a rerun; existing successful files are skipped. A nonzero exit code indicates failed downloads or invalid existing files, while missing supplier images remain explicitly recorded.

The existing `/api/image/:barcode` handler can serve these files from the default directory. This download does not set `Product.img`, upload files to another host or change supplier prices.

Completed on 22 November 2026 for the 6,811 new products: **5,669 JPEGs saved** (29.4 MB) and **1,142 products with no supplier image**, with zero download failures. Every saved file was decoded and verified as JPEG. Most supplier images are 150 × 150 pixels; one is 94 × 150. See [verification results](evidence/activehub-image-download-2026-11-22.json).

Validation:

```sh
node --test tests/activehubImages.test.js
```
