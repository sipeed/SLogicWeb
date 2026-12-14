import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uploadSite, signRequest, IMMUTABLE_CACHE, MUTABLE_CACHE } from './upload-oss.mjs';

const config = { accessKeyId: 'test-ak', accessKeySecret: 'test-sk', securityToken: 'test-token', bucket: 'test-bucket', region: 'cn-shenzhen' };
const files = ['index.html', 'ota/index.html', 'ota/batch.html', 'ota/firmware.json', 'ota/src/app.mjs', 'sw.js', 'manifest.webmanifest', 'pyodide/123456abcdef/pyodide.asm.wasm', 'assets/main-12345678.js', 'icons/icon-maskable-512.png', 'ota-redirect.html', 'assets/main-12345678.js.map'];
const md5 = text => createHash('md5').update(text).digest();
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'slogic-oss-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of files) {
    await mkdir(join(root, file, '..'), { recursive: true });
    await writeFile(join(root, file), 'fixture:' + file);
  }
  return root;
}
const keyOf = url => decodeURIComponent(new URL(url).pathname.slice(1));
const response = (status, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(headers), body: null });
const putOk = init => response(200, { etag: '"' + md5(init.body).toString('hex').toUpperCase() + '"' });
// Every object is missing unless the test says otherwise; PUTs are acknowledged correctly.
function transport(onPut = (url, init) => putOk(init), onHead = () => response(404)) {
  return (url, init) => (init.method === 'HEAD' ? onHead(url, init) : onPut(url, init));
}
const publish = (dist, fetcher, options = {}, cfg = config) => uploadSite(dist, cfg, fetcher, async () => {}, options);

test('V1 signature matches the documented string-to-sign', () => {
  const headers = { 'Content-Type': 'text/html', 'Content-MD5': 'abc==', Date: 'Thu, 17 Nov 2005 18:49:58 GMT', 'X-OSS-Meta-B': ' 2 ', 'x-oss-meta-a': '1' };
  const expected = 'OSS ak:' + createHmac('sha1', 'sk').update(
    'PUT\nabc==\ntext/html\nThu, 17 Nov 2005 18:49:58 GMT\nx-oss-meta-a:1\nx-oss-meta-b:2\n/b/dir/f.html').digest('base64');
  assert.equal(signRequest({ method: 'PUT', bucket: 'b', key: 'dir/f.html', headers, accessKeyId: 'ak', accessKeySecret: 'sk' }), expected);
});

test('publishes actual bytes with explicit MIME and cache; resources finish before HTML and SW', async t => {
  const root = await fixture(t);
  const completed = [], puts = new Map();
  const result = await publish(root, transport(async (url, init) => {
    assert.ok(url.startsWith('https://test-bucket.oss-cn-shenzhen.aliyuncs.com/'));
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['x-oss-security-token'], 'test-token');
    assert.match(init.headers.Authorization, /^OSS test-ak:/);
    const key = keyOf(url);
    if (key.endsWith('.html')) assert.equal(completed.filter(k => !k.endsWith('.html') && k !== 'sw.js').length, 6);
    if (key === 'sw.js') assert.equal(completed.length, files.length - 2);
    assert.equal(init.body.toString(), 'fixture:' + key);
    assert.equal(init.headers['Content-MD5'], md5('fixture:' + key).toString('base64'));
    puts.set(key, init.headers);
    await new Promise(resolve => setTimeout(resolve, key.endsWith('.wasm') ? 25 : 1));
    completed.push(key);
    return putOk(init);
  }));
  assert.equal(result.files, files.length);
  assert.equal(result.mapsDeferred, 1);
  assert.equal(puts.has('assets/main-12345678.js.map'), false);
  assert.equal(puts.get('pyodide/123456abcdef/pyodide.asm.wasm')['Content-Type'], 'application/wasm');
  assert.equal(puts.get('ota/src/app.mjs')['Content-Type'], 'text/javascript');
  assert.equal(puts.get('manifest.webmanifest')['Content-Type'], 'application/manifest+json');
  for (const key of ['index.html', 'ota/index.html', 'ota/batch.html', 'ota/firmware.json', 'ota/src/app.mjs', 'sw.js', 'manifest.webmanifest', 'icons/icon-maskable-512.png', 'ota-redirect.html']) {
    assert.equal(puts.get(key)['Cache-Control'], MUTABLE_CACHE, key);
  }
  assert.equal(puts.get('assets/main-12345678.js')['Cache-Control'], IMMUTABLE_CACHE);
  assert.equal(puts.get('pyodide/123456abcdef/pyodide.asm.wasm')['Cache-Control'], IMMUTABLE_CACHE);
});

test('identical immutable objects are skipped; mutable ones are always rewritten', async t => {
  const root = await fixture(t), puts = [], heads = [];
  const existing = key => ({
    etag: '"' + md5('fixture:' + key).toString('hex').toUpperCase() + '"', 'content-length': String(('fixture:' + key).length),
    'content-type': key.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', 'cache-control': IMMUTABLE_CACHE,
    'x-oss-object-type': 'Normal', 'x-oss-storage-class': 'Standard',
  });
  const result = await publish(root, transport((url, init) => { puts.push(keyOf(url)); return putOk(init); },
    (url, init) => { heads.push(keyOf(url)); assert.equal(init.headers['Accept-Encoding'], 'identity'); return response(200, existing(keyOf(url))); }));
  assert.deepEqual(heads.sort(), ['assets/main-12345678.js', 'pyodide/123456abcdef/pyodide.asm.wasm']);
  assert.equal(result.skipped, 2);
  assert.equal(puts.includes('assets/main-12345678.js'), false);
  assert.ok(puts.includes('index.html') && puts.includes('sw.js') && puts.includes('icons/icon-maskable-512.png'));
});

test('immutable object with wrong type, cache, encoding or content is rewritten', async t => {
  for (const [name, change] of [
    ['type', { 'content-type': 'application/octet-stream' }],
    ['cache', { 'cache-control': 'no-cache' }],
    ['missing cache', { 'cache-control': undefined }],
    ['encoding', { 'content-encoding': 'aws-chunked' }],
    ['content', { etag: '"00000000000000000000000000000000"' }],
    ['storage class', { 'x-oss-storage-class': 'Archive' }],
  ]) {
    const root = await fixture(t), puts = [];
    const key = 'pyodide/123456abcdef/pyodide.asm.wasm';
    const headers = {
      etag: '"' + md5('fixture:' + key).toString('hex').toUpperCase() + '"', 'content-length': String(('fixture:' + key).length),
      'content-type': 'application/wasm', 'cache-control': IMMUTABLE_CACHE, 'x-oss-object-type': 'Normal', 'x-oss-storage-class': 'Standard', ...change,
    };
    for (const [k, v] of Object.entries(headers)) if (v === undefined) delete headers[k];
    await publish(root, transport((url, init) => { puts.push(keyOf(url)); return putOk(init); },
      url => (keyOf(url) === key ? response(200, headers) : response(404))));
    assert.ok(puts.includes(key), name);
  }
});

test('failed dependency retries, blocks HTML/SW, and returns failure', async t => {
  const root = await fixture(t), calls = [];
  await assert.rejects(publish(root, transport((url, init) => {
    const key = keyOf(url); calls.push(key);
    return key.endsWith('.wasm') ? response(503) : putOk(init);
  })), /upload failed.*wasm.*HTTP 503/);
  assert.equal(calls.filter(k => k.endsWith('.wasm')).length, 3);
  assert.equal(calls.some(k => k.endsWith('.html') || k === 'sw.js'), false);
});

test('permission errors are not retried and not mistaken for a missing object', async t => {
  const root = await fixture(t), heads = [];
  await assert.rejects(publish(root, transport(undefined, url => { heads.push(keyOf(url)); return response(403); })), /stat failed.*HTTP 403/);
  assert.equal(heads.filter(k => k === heads[0]).length, 1);
});

test('an ETag that does not match the bytes is a failure, not an acknowledgement', async t => {
  const root = await fixture(t);
  await assert.rejects(publish(root, transport(() => response(200, { etag: '"DEADBEEF"' }))), /invalid upload acknowledgement/);
});

test('incomplete artifact, missing credentials or a foreign endpoint cannot start any request', async t => {
  const root = await fixture(t);
  let calls = 0;
  const noFetch = async () => { calls++; throw new Error('unexpected fetch'); };
  await assert.rejects(publish(root, noFetch, {}, { ...config, accessKeySecret: '' }), /required/);
  await assert.rejects(publish(root, noFetch, {}, { ...config, bucket: 'evil.example.com/x' }), /invalid OSS_BUCKET/);
  await assert.rejects(publish(root, noFetch, {}, { ...config, region: 'cn-shenzhen.evil.com/' }), /invalid OSS_BUCKET or OSS_REGION/);
  await rm(join(root, 'ota/batch.html'));
  await assert.rejects(publish(root, noFetch), /artifact missing ota\/batch.html/);
  assert.equal(calls, 0);
});

test('source-map pass publishes only maps and never fails', async t => {
  const root = await fixture(t), puts = [];
  const result = await publish(root, transport((url) => { puts.push(keyOf(url)); return response(500); }), { sourceMaps: true });
  assert.deepEqual(puts, Array(3).fill('assets/main-12345678.js.map'));
  assert.equal(result.mapsFailed, 1);
});
