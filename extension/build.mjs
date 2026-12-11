// Bundles the extension into dist/ with esbuild.
//
// esbuild rather than webpack: this extension has three entry points and no
// loaders, so webpack would add a config file and roughly 100 transitive
// packages to do what one 60-line script does. esbuild is a single dependency
// and the whole build runs in about 30 ms, which matters because the
// typecheck-build-reload loop is how the MV3 lifetime bugs get found.
//
// `node build.mjs --store` also writes dist-store/, the Chrome Web Store
// package: dist/ with "key" and "update_url" removed from the manifest. The
// store signs with its own key and serves its own updates, and refuses an
// upload that carries either field.
//
// Types are NOT checked here. esbuild strips types without reading them, so
// `yarn typecheck` (tsc --noEmit) is a separate, required step and CI runs
// both.

import { build, context } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = resolve(root, "dist");
const distStore = resolve(root, "dist-store");
const watch = process.argv.includes("--watch");
const store = process.argv.includes("--store");

const manifest = JSON.parse(await readFile(resolve(root, "manifest.json"), "utf8"));

/** Entry points. Each one becomes a top-level file in dist/, named by the manifest. */
const entryPoints = [
  resolve(root, "src/sw.ts"),
  resolve(root, "src/popup.ts"),
  resolve(root, "src/connect.ts"),
];

const options = {
  entryPoints,
  outdir: dist,
  bundle: true,
  format: "esm",
  target: "chrome116",
  platform: "browser",
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  legalComments: "none",
  logLevel: "info",
};

// The version the extension reports on GET /v1/stream is read at runtime from
// chrome.runtime.getManifest(), not baked in here, so the build and the
// manifest cannot disagree about which build is running.

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// The manifest is copied rather than generated, so the file a human reads is
// the file Chrome loads.
await writeFile(resolve(dist, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
await cp(resolve(root, "popup.html"), resolve(dist, "popup.html"));
await cp(resolve(root, "connect.html"), resolve(dist, "connect.html"));
// The toolbar icon. Without it Chrome draws a grey puzzle piece and leaves
// the extension unpinned, which reads to a human as "it did not install".
await cp(resolve(root, "icons"), resolve(dist, "icons"), { recursive: true });

/** locate.js, which wait-for injects through chrome.scripting. A classic
 * script, not a module, because chrome.scripting runs files that way. */
const locateOptions = {
  ...options,
  entryPoints: [resolve(root, "src/locateworld.ts")],
  outdir: undefined,
  outfile: resolve(dist, "locate.js"),
  format: "iife",
};

if (watch) {
  await build(locateOptions);
  const ctx = await context(options);
  await ctx.watch();
  console.log("watching, dist/ is loadable as an unpacked extension");
} else {
  await build(options);
  await build(locateOptions);
  console.log(`built browser-bridge ${manifest.version} into dist/`);
  if (store) {
    await rm(distStore, { recursive: true, force: true });
    await cp(dist, distStore, { recursive: true });
    const { key: _key, update_url: _updateUrl, ...storeManifest } = manifest;
    await writeFile(resolve(distStore, "manifest.json"), JSON.stringify(storeManifest, null, 2) + "\n");
    console.log(`built the Chrome Web Store package into dist-store/, without key and update_url`);
  }
}
