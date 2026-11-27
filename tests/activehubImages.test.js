import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { imageCandidates, downloadProduct, downloadManifest } from '../scripts/downloadActivehubImages.js';

const root = 'https://dwkixqm8iauf4.cloudfront.net/external/cc/images/';
const product = { productId: 'new-product', barcode: '0024000024675', title: 'Fruit cocktail', urls: [root + 'MOBILE/a.png', root + '60x60/a.png'] };
async function folder(t) { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'activehub-images-')); t.after(() => fs.rm(dir, { recursive: true, force: true })); return dir; }
const png = () => sharp({ create: { width: 12, height: 10, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();

test('larger source image is preferred and null placeholders or unrelated hosts are excluded', () => {
  assert.deepEqual(imageCandidates({ image: product.urls[1], images: { '60x60': product.urls[1], MOBILE: product.urls[0], invalid: 'https://dwkixqm8iauf4.cloudfront.net/external/cc/null', untrusted: 'https://example.com/image.jpg' } }), product.urls);
});

test('PNG becomes a real JPEG named with the unchanged barcode, and a rerun preserves it', async t => {
  const dir = await folder(t), input = await png(); let requests = 0;
  const fetcher = async () => { requests++; return new Response(input, { headers: { 'content-type': 'image/png' } }); };
  const result = await downloadProduct(product, dir, { fetcher });
  assert.equal(result.status, 'downloaded'); assert.equal(result.filename, '0024000024675.jpg');
  const filename = path.join(dir, result.filename), saved = await fs.readFile(filename);
  assert.equal((await sharp(saved).metadata()).format, 'jpeg'); assert.equal(result.width, 12);
  assert.equal((await downloadProduct(product, dir, { fetcher })).status, 'existing');
  assert.equal(requests, 1); assert.deepEqual(await fs.readFile(filename), saved);
  assert.deepEqual(await fs.readdir(dir), [result.filename]);
});

test('unavailable larger image falls back; transient request failures retry', async t => {
  const dir = await folder(t), input = await png(), requests = [];
  const fetcher = async url => { requests.push(url); if (url === product.urls[0]) return new Response('', { status: 404 }); if (requests.length === 2) return new Response('', { status: 503 }); return new Response(input, { headers: { 'content-type': 'image/png' } }); };
  const result = await downloadProduct(product, dir, { fetcher, retryDelayMs: 1 });
  assert.equal(result.status, 'downloaded'); assert.equal(result.sourceUrl, product.urls[1]); assert.equal(requests.length, 3);
});

test('missing source, unsafe filenames and existing invalid images never get overwritten', async t => {
  const dir = await folder(t), fetcher = () => { throw new Error('No network expected'); };
  assert.equal((await downloadProduct({ ...product, barcode: '../escape' }, dir, { fetcher })).status, 'invalid_barcode');
  assert.equal((await downloadProduct({ ...product, urls: [] }, dir, { fetcher })).status, 'no_source_image');
  const target = path.join(dir, product.barcode + '.jpg'); await fs.writeFile(target, 'keep existing bytes');
  assert.equal((await downloadProduct(product, dir, { fetcher })).status, 'existing_invalid');
  assert.equal(await fs.readFile(target, 'utf8'), 'keep existing bytes');
});

test('HTML or oversized responses are not saved as product JPEGs; independent products continue', async t => {
  const dir = await folder(t);
  const html = await downloadProduct(product, dir, { fetcher: async () => new Response('<html>Login</html>', { headers: { 'content-type': 'text/html' } }), retries: 0 });
  assert.equal(html.status, 'failed'); assert.deepEqual(await fs.readdir(dir), []);
  const large = await downloadProduct(product, dir, { fetcher: async () => new Response('x', { headers: { 'content-type': 'image/png', 'content-length': '30000000' } }), retries: 0 });
  assert.equal(large.status, 'failed'); assert.deepEqual(await fs.readdir(dir), []);
  const input = await png(), rows = await downloadManifest({ products: [{ ...product, urls: [] }, { ...product, productId: 'second', barcode: '5010511482313' }] }, dir, { concurrency: 2, fetcher: async () => new Response(input, { headers: { 'content-type': 'image/png' } }) });
  assert.deepEqual(rows.map(row => row.status), ['no_source_image', 'downloaded']);
});
