# Deployment

[The deployment workflow](../.github/workflows/deploy-pages.yml) builds on pushes to
`main` and publishes the same artifact to GitHub Pages (overseas DNS line) and to the
Alibaba Cloud OSS bucket behind the Alibaba Cloud CDN (mainland DNS line). It includes the
analyzer, decoder runtime, offline shell, and OTA pages. Build output is not committed.

## Configuration

- Set GitHub Pages to **GitHub Actions** and allow deployments from `main`.
- Mainland publishing needs no repository secrets: the `publish-aliyun` job gets
  short-lived credentials through GitHub OIDC (RAM role `deploy-slogicweb`, trusted for
  this repository's `main` branch only; it may write the bucket `slogic-sipeed-com` and
  refresh `slogic.sipeed.com` on the CDN). Bucket, region, role and CDN domain are set in
  the workflow.

The workflow checks out submodules, vendors runtime assets, runs checks, and stages
`sub_service/ota` under `/ota/`. Refer to the workflow for the exact build commands.
The hosted build uses an absolute base of `/`.

## Hosting requirements

- Use HTTPS for WebUSB. Serve `.wasm` as `application/wasm` and JavaScript modules
  with a JavaScript MIME type.
- Keep HTML, `sw.js`, manifests, and other mutable entry points fresh. Content-hashed
  assets may be cached; retain old hashed files so open tabs remain usable.
- Serve `/ota/` as a directory. The bare `/ota` URL must navigate there before its
  relative scripts and styles load. Missing assets must return 404.

[The publisher](../.github/scripts/upload-oss.mjs) uploads resources before HTML
and the service worker with an explicit Content-Type and Cache-Control (hashed files
one year, everything else `no-cache`), skipping hashed files that are already present
byte-for-byte; [the CDN script](../.github/scripts/purge-aliyun-cdn.sh) then refreshes
the unhashed URLs and verifies a pinned edge serves this build.
Incomplete uploads fail the job. Source maps are left out of that pass and uploaded
in a separate step after the CDN purge (`--source-maps`); a failed map is only a
warning, since only DevTools fetches them.

## Verification

```sh
node --test .github/scripts/upload-oss.test.mjs
```

Before publishing, check that the analyzer and both OTA pages load, decoder assets
have the correct MIME types, and refreshed entry points match the build artifact.
