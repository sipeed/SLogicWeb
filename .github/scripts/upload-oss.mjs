// Publish the exact Pages artifact to the Alibaba Cloud OSS bucket behind the mainland
// CDN. Keep old objects for open tabs/rollback, and upload resources -> HTML -> sw.js so
// a new worker never sees an incomplete release.
//
// OSS never guesses Content-Type from the extension, so every PUT sets it (a .wasm stored
// as octet-stream breaks Pyodide's streaming compile), and content-addressed files carry
// "public, max-age=31536000" explicitly.
//
// Credentials are the short-lived STS triple exported by
// aliyun/configure-aliyun-credentials-action (GitHub OIDC; no long-lived key).
import { createHash, createHmac } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
export const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm', '.zip': 'application/zip', '.map': 'application/json',
  '.txt': 'text/plain', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

// Query-stamped OTA modules and all unversioned entry points must revalidate.
// Only content-addressed files are allowed a persistent browser cache.
export const immutableKey = key => !key.endsWith('.html') && !key.startsWith('ota/') && !key.startsWith('icons/') && (
  /-[A-Za-z0-9_-]{8,}\.[a-z0-9.]+$/.test(key) || /^pyodide\/[a-f0-9]{8,}\//.test(key)
);

export const IMMUTABLE_CACHE = 'public, max-age=31536000';
export const MUTABLE_CACHE = 'no-cache';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const httpError = status => Object.assign(new Error('HTTP ' + status), {
  retryable: status === 408 || status === 429 || (status >= 500 && status < 600),
});
const invalid = message => Object.assign(new Error(message), { retryable: false });

// OSS header signature (V1): HMAC-SHA1 over verb, MD5, type, date, x-oss-* headers, resource.
export function signRequest({ method, bucket, key, headers, accessKeyId, accessKeySecret }) {
  const ossHeaders = Object.keys(headers)
    .filter(name => name.toLowerCase().startsWith('x-oss-'))
    .map(name => [name.toLowerCase(), String(headers[name]).trim()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => name + ':' + value + '\n')
    .join('');
  const text = [method, headers['Content-MD5'] || '', headers['Content-Type'] || '', headers.Date, ''].join('\n')
    + ossHeaders + '/' + bucket + '/' + key;
  return 'OSS ' + accessKeyId + ':' + createHmac('sha1', accessKeySecret).update(text).digest('base64');
}

// sourceMaps=false publishes the site without *.map files (failures are fatal);
// sourceMaps=true publishes only the maps, best-effort, after the CDN refresh.
export async function uploadSite(dist, config, fetcher = fetch, pause = delay, { sourceMaps = false, now = () => new Date() } = {}) {
  const { accessKeyId, accessKeySecret, securityToken, bucket, region } = config;
  // securityToken is set for STS credentials (CI); a plain RAM key has none.
  if (!accessKeyId || !accessKeySecret || !bucket || !region) {
    throw new Error('ALIBABA_CLOUD_ACCESS_KEY_ID, ALIBABA_CLOUD_ACCESS_KEY_SECRET, OSS_BUCKET and OSS_REGION are required');
  }
  // Credentials only ever go to this bucket's own OSS endpoint.
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z]{2}-[a-z0-9-]+$/.test(region)) {
    throw new Error('invalid OSS_BUCKET or OSS_REGION');
  }
  const origin = 'https://' + bucket + '.oss-' + region + '.aliyuncs.com';
  async function walk(dir) {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('refusing symlink: ' + path);
      if (entry.isDirectory()) out.push(...await walk(path));
      else if (entry.isFile()) out.push({ path, key: relative(dist, path).split(sep).join('/') });
    }
    return out;
  }
  const files = await walk(dist);
  const keys = new Set(files.map(f => f.key));
  for (const key of ['index.html', 'ota-redirect.html', 'ota/index.html', 'ota/batch.html', 'ota/firmware.json', 'sw.js', 'manifest.webmanifest']) {
    if (!keys.has(key)) throw new Error('artifact missing ' + key);
  }
  if (!files.some(f => f.key.endsWith('.wasm'))) throw new Error('artifact missing Pyodide WASM');
  let uploaded = 0, skipped = 0, mapsFailed = 0;
  async function retry(operation, key, action) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try { return await action(); }
      catch (error) {
        if (error.retryable === false || attempt === 3) {
          throw new Error(operation + ' failed for ' + key + ': ' + error.message);
        }
        // Names and status only; never log response bodies or signed headers.
        console.warn('retry ' + operation + ' ' + key + ' after attempt ' + attempt + ': ' + error.message);
        await pause(1000 * 2 ** (attempt - 1));
      }
    }
  }
  function request(method, key, headers, body, timeout) {
    const all = { ...headers, Date: now().toUTCString(), ...(securityToken ? { 'x-oss-security-token': securityToken } : {}) };
    all.Authorization = signRequest({ method, bucket, key, headers: all, accessKeyId, accessKeySecret });
    const url = origin + '/' + key.split('/').map(encodeURIComponent).join('/');
    return fetcher(url, { method, headers: all, body, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  }
  async function stat(key) {
    return retry('stat', key, async () => {
      // OSS gzips compressible objects (e.g. JSON source maps) for a client that accepts
      // it, and then drops ETag and Content-Length; fetch() asks for gzip by default.
      const response = await request('HEAD', key, { 'Accept-Encoding': 'identity' }, undefined, 15000);
      try { await response.body?.cancel(); } catch {}
      if (response.status === 404) return null;
      if (!response.ok) throw httpError(response.status);
      const h = name => response.headers.get(name);
      const size = Number(h('content-length'));
      if (!Number.isSafeInteger(size) || size < 0) throw invalid('invalid object metadata');
      return {
        etag: (h('etag') || '').replace(/"/g, '').toUpperCase(), size,
        type: h('content-type'), cache: h('cache-control'),
        encoding: h('content-encoding'), disposition: h('content-disposition'),
        objectType: h('x-oss-object-type'), storageClass: h('x-oss-storage-class'),
      };
    });
  }
  async function upload(file) {
    const data = await readFile(file.path);
    const mime = MIME[extname(file.key).toLowerCase()] || 'application/octet-stream';
    const immutable = immutableKey(file.key);
    const cache = immutable ? IMMUTABLE_CACHE : MUTABLE_CACHE;
    const md5 = createHash('md5').update(data).digest();
    if (immutable) {
      const existing = await stat(file.key);
      // Only skip an object that is byte-identical and carries exactly the headers this
      // publisher would write; anything else is rewritten.
      if (existing && existing.etag === md5.toString('hex').toUpperCase() && existing.size === data.length
        && existing.type === mime && existing.cache === cache && !existing.encoding && !existing.disposition
        && existing.objectType === 'Normal' && existing.storageClass === 'Standard') {
        skipped++;
        return;
      }
    }
    await retry('upload', file.key, async () => {
      const response = await request('PUT', file.key, {
        'Content-Type': mime, 'Content-MD5': md5.toString('base64'), 'Cache-Control': cache,
      }, data, 120000);
      try { await response.body?.cancel(); } catch {}
      if (!response.ok) throw httpError(response.status);
      const etag = (response.headers.get('etag') || '').replace(/"/g, '').toUpperCase();
      if (etag !== md5.toString('hex').toUpperCase()) throw invalid('invalid upload acknowledgement');
    });
    uploaded++;
  }
  async function uploadGroup(group, run = upload) {
    // Bound cross-region traffic; stop queuing after failure and await in-flight work.
    let next = 0, failure;
    const results = await Promise.allSettled(Array.from({ length: Math.min(4, group.length) }, async () => {
      while (!failure && next < group.length) {
        try { await run(group[next++]); }
        catch (error) { failure ||= error; throw error; }
      }
    }));
    const rejected = results.find(result => result.status === 'rejected');
    if (rejected) throw rejected.reason;
  }
  const maps = files.filter(f => f.key.endsWith('.map'));
  if (sourceMaps) {
    await uploadGroup(maps, async file => {
      try { await upload(file); } catch (error) {
        mapsFailed++;
        console.log('::warning::source map not published: ' + error.message);
      }
    });
    return { maps: maps.length, uploaded, skipped, mapsFailed, bucket };
  }
  const assets = files.filter(f => !f.key.endsWith('.html') && f.key !== 'sw.js' && !f.key.endsWith('.map'));
  const html = files.filter(f => f.key.endsWith('.html'));
  await uploadGroup(assets);
  await uploadGroup(html);
  await uploadGroup(files.filter(f => f.key === 'sw.js'));
  return { files: files.length, assets: assets.length, html: html.length, mapsDeferred: maps.length, uploaded, skipped, bucket };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const unknown = args.filter(arg => arg.startsWith('--') && arg !== '--source-maps');
  if (unknown.length) { console.error('unknown option: ' + unknown.join(' ')); process.exit(2); }
  const sourceMaps = args.includes('--source-maps');
  uploadSite(args.find(arg => !arg.startsWith('--')) || 'dist', {
    accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
    accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
    securityToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
    bucket: process.env.OSS_BUCKET,
    region: process.env.OSS_REGION,
  }, fetch, delay, { sourceMaps }).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
