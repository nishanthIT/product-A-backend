import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { database } from '../src/services/supplierScraping/store.js';
import { gtin } from '../src/services/productBarcodes.js';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imageHost = 'dwkixqm8iauf4.cloudfront.net';
const maxBytes = 20 * 1024 * 1024;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function imageCandidates(source = {}) {
  return [...new Set([source.images?.MOBILE, ...Object.entries(source.images || {}).filter(([key]) => key !== 'MOBILE' && key !== '60x60').map(([, value]) => value), source.images?.['60x60'], source.image])]
    .filter(value => {
      if (typeof value !== 'string') return false;
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.hostname === imageHost && !url.username && !url.password
          && url.pathname.startsWith('/external/cc/images/') && /\.(png|jpe?g|webp)$/i.test(url.pathname);
      } catch { return false; }
    });
}

export async function createManifest(db, jobId) {
  const job = (await db.query('SELECT id,supplier FROM "SupplierScrapeJob" WHERE id=$1', [jobId])).rows[0];
  if (job?.supplier !== 'COSTCUTTER') throw new Error('Choose an existing ActiveHub/COSTCUTTER scrape job.');
  // The immutable synchronized review identifies products created by this job.
  // Collect every source listing for each new product, including alternate packs.
  const rows = (await db.query(`WITH new_products AS (
    SELECT DISTINCT review->>'productId' id FROM "SupplierScrapeRecord"
    WHERE "jobId"=$1 AND review->>'status'='SYNCED' AND review->>'createProduct'='true')
    SELECT p.id,p.barcode,p.title,r.source#>'{source_fields,images}' images,
      r.source#>>'{source_fields,image}' image
    FROM new_products n JOIN "Product" p ON p.id=n.id
    JOIN "SupplierScrapeRecord" r ON r.review->>'productId'=p.id AND r."jobId"=$1 AND r.review->>'status'='SYNCED'
    ORDER BY p.barcode,r.id`, [jobId])).rows;
  const products = new Map();
  for (const row of rows) {
    const product = products.get(row.id) || { productId: row.id, barcode: row.barcode, title: row.title, urls: [] };
    product.urls = [...new Set([...product.urls, ...imageCandidates(row)])];
    products.set(row.id, product);
  }
  return { schemaVersion: 1, jobId, createdAt: new Date().toISOString(), products: [...products.values()] };
}

async function imageInfo(filename) {
  const result = await sharp(filename, { limitInputPixels: 40000000 }).metadata();
  if (result.format !== 'jpeg' || !result.width || !result.height) throw new Error('Existing file is not a valid JPEG; preserved without overwriting.');
  // Metadata alone can succeed for a truncated file. Decode before resuming.
  await sharp(filename, { limitInputPixels: 40000000 }).stats();
  return { width: result.width, height: result.height, bytes: (await fs.stat(filename)).size };
}

async function fetchImage(url, fetcher, timeoutMs) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: { Accept: 'image/*' } });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`Image server returned HTTP ${response.status}`), { status: response.status });
  }
  if (!/^image\/(png|jpe?g|webp)(?:;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel(); throw new Error('Server response is not a supported image.');
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel(); throw new Error('Image exceeds 20 MB.');
  }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Image exceeds 20 MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function downloadProduct(product, directory, { fetcher = fetch, timeoutMs = 30000, retries = 2, retryDelayMs = 1000 } = {}) {
  const result = { productId: product.productId, barcode: product.barcode, title: product.title };
  if (typeof product.barcode !== 'string' || !/^\d{8,14}$/.test(product.barcode) || !gtin(product.barcode))
    return { ...result, status: 'invalid_barcode' };
  const filename = `${product.barcode}.jpg`, target = path.join(directory, filename);
  try { return { ...result, status: 'existing', filename, ...await imageInfo(target) }; }
  catch (error) {
    if (error.code !== 'ENOENT' && await fs.stat(target).then(() => true, () => false))
      return { ...result, status: 'existing_invalid', filename, error: 'Existing image could not be decoded; preserved without overwriting.' };
  }
  const urls = imageCandidates({ images: Object.fromEntries((product.urls || []).map((url, index) => [String(index), url])) });
  if (!urls.length) return { ...result, status: 'no_source_image' };
  let lastError;
  for (const url of urls) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      let temporary;
      try {
        const input = await fetchImage(url, fetcher, timeoutMs);
        const output = await sharp(input, { limitInputPixels: 40000000 }).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true }).toBuffer({ resolveWithObject: true });
        temporary = path.join(directory, `.${filename}.${randomUUID()}.part`);
        await fs.writeFile(temporary, output.data, { flag: 'wx' });
        // Hard-link publication is atomic and cannot overwrite a concurrent file.
        try { await fs.link(temporary, target); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          return { ...result, status: 'existing', filename, ...await imageInfo(target) };
        }
        return { ...result, status: 'downloaded', filename, sourceUrl: url, width: output.info.width, height: output.info.height, bytes: output.info.size };
      } catch (error) {
        lastError = error.status ? `HTTP ${error.status}` : error.name === 'TimeoutError' ? 'Image request timed out.' : error.message;
        if (error.status && ![408,429,500,502,503,504].includes(error.status)) break;
        if (attempt < retries) await delay(retryDelayMs * 2 ** attempt);
      } finally { if (temporary) await fs.unlink(temporary).catch(() => {}); }
    }
  }
  return { ...result, status: 'failed', error: lastError };
}

export async function downloadManifest(manifest, directory, { concurrency = 4, onProgress = () => {}, ...options } = {}) {
  await fs.mkdir(directory, { recursive: true });
  const rows = new Array(manifest.products.length); let next = 0, completed = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < manifest.products.length) {
      const index = next++;
      rows[index] = await downloadProduct(manifest.products[index], directory, options);
      completed++; await onProgress({ completed, total: rows.length, row: rows[index], results: rows.filter(Boolean) });
      await delay(100);
    }
  }));
  return rows;
}

function argumentsOf(argv) {
  const options = { output: path.join(backend, 'images'), concurrency: 4, limit: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--help') options.help = true;
    else if (['--job','--output','--manifest','--concurrency','--limit'].includes(flag)) {
      const value = argv[++i]; if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      options[flag.slice(2)] = ['--concurrency','--limit'].includes(flag) ? Number(value) : value;
    } else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 8) throw new Error('Concurrency must be 1–8.');
  if (options.limit != null && (!Number.isInteger(options.limit) || options.limit < 1)) throw new Error('Limit must be a positive integer.');
  return options;
}

async function main() {
  const args = argumentsOf(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/downloadActivehubImages.js --job JOB_ID [--dry-run] [--output DIRECTORY] [--concurrency 4] [--limit N]\nResume without a database query: --manifest PATH\nOnly new synchronized ActiveHub products are selected. Existing JPEGs are validated and preserved. No database writes.'); return;
  }
  if (!args.job && !args.manifest) throw new Error('--job or --manifest is required.');
  let manifest;
  if (args.manifest) manifest = JSON.parse(await fs.readFile(args.manifest, 'utf8'));
  else { const db = database(); try { manifest = await createManifest(db, args.job); } finally { await db.end(); } }
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.products) || !/^[a-zA-Z0-9-]+$/.test(manifest.jobId)) throw new Error('Invalid image manifest.');
  const reportDirectory = path.join(backend, '.private-supplier-scrapes', 'images', manifest.jobId);
  await fs.mkdir(reportDirectory, { recursive: true, mode: 0o700 });
  const manifestFile = path.join(reportDirectory, 'manifest.json');
  await fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  const selected = { ...manifest, products: args.limit ? manifest.products.slice(0, args.limit) : manifest.products };
  const output = path.resolve(args.output), withSource = selected.products.filter(p => p.urls.length).length;
  console.log(JSON.stringify({ jobId: manifest.jobId, newProducts: manifest.products.length, selected: selected.products.length, withSourceImage: withSource, noSourceImage: selected.products.length - withSource, output, manifest: manifestFile, dryRun: args.dryRun }));
  if (args.dryRun) return;
  const startedAt = new Date().toISOString(), reportFile = path.join(reportDirectory, 'report.json');
  let reportWrites = Promise.resolve();
  const save = (results, finished = false) => {
    const counts = {}; for (const row of results) counts[row.status] = (counts[row.status] || 0) + 1;
    const report = { jobId: manifest.jobId, output, startedAt, updatedAt: new Date().toISOString(), finished, selected: selected.products.length, completed: results.length, counts, results };
    reportWrites = reportWrites.then(async () => {
      const temporary = `${reportFile}.tmp`; await fs.writeFile(temporary, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 }); await fs.rename(temporary, reportFile);
    }); return reportWrites;
  };
  const results = await downloadManifest(selected, output, { concurrency: args.concurrency, onProgress: async ({ completed, total, results }) => {
    if (completed % 100 === 0 || completed === total) { console.log(`Processed ${completed}/${total}`); await save(results); }
  } });
  await save(results, true);
  const csvCell = value => '"' + String(value ?? '').replaceAll('"', '""') + '"';
  const unavailable = results.filter(row => !['downloaded','existing'].includes(row.status));
  await fs.writeFile(path.join(reportDirectory, 'unavailable-images.csv'), [
    ['barcode','product_name','status','error'].map(csvCell).join(','),
    ...unavailable.map(row => [row.barcode,row.title,row.status,row.error].map(csvCell).join(',')),
  ].join('\n') + '\n', { mode: 0o600 });
  const counts = {}; for (const row of results) counts[row.status] = (counts[row.status] || 0) + 1;
  console.log(JSON.stringify({ completed: results.length, counts, output, report: reportFile }));
  if (results.some(row => ['failed','existing_invalid','invalid_barcode'].includes(row.status))) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
