/**
 * Post-build service worker generation script.
 *
 * Generates a production service worker using workbox-build after
 * the Vite/TanStack Start build completes.
 *
 * Usage: node scripts/generate-sw.mjs [client dir, default dist/client]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { loadEnv } from "vite";
import { generateSW } from "workbox-build";

import { readAppShell } from "./sw-app-shell.mjs";

const clientDir = resolve(process.argv[2] ?? resolve(import.meta.dirname, "../dist/client"));

/**
 * Vite's content hash in an output name (`index-Bk9j37oz.js`). Workbox gives
 * matching URLs no revision, which also means it fetches them with the default
 * cache mode — so installing the SW reads the shell from the HTTP cache the
 * page just filled (`/assets/*` is `immutable`, see public/_headers) instead of
 * downloading it a second time with `cache: "reload"`.
 */
const HASHED_ASSET_RE = /-[\w-]{8}\.\w+$/u;

/** Static, user-agnostic page served for a navigation the network failed. */
const OFFLINE_FALLBACK_URL = "/offline.html";

/**
 * The desktop shell's offline page, kept by `public/offline-shell-sw.js`; the server renders it for nobody (the
 * `OFFLINE_SHELL_PATH` branch of `src/lib/root-before-load.ts`, which must name the same path).
 */
const OFFLINE_SHELL_URL = "/offline-shell";

try {
    const appShell = readAppShell(clientDir, loadEnv("production", resolve(import.meta.dirname, ".."), "VITE_"));
    const swDest = resolve(clientDir, "sw.js");
    const { count, size, warnings } = await generateSW({
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        globDirectory: clientDir,
        dontCacheBustURLsMatching: HASHED_ASSET_RE,
        globIgnores: ["**/node_modules/**", "sw.js", "workbox-*.js"],
        // The shell, plus the root-level icons and manifest the install prompt
        // and an offline start need. Nothing else — see readAppShell.
        globPatterns: [...appShell.files, "*.{ico,svg}", "manifest.json", OFFLINE_FALLBACK_URL.slice(1)],
        // Plain JS the generated worker imports, so its handlers survive every
        // regeneration: Web Push (`push` / `notificationclick`) and the
        // `activate` sweep of runtime caches older workers left behind, and the
        // desktop shell's offline cold start (it must register its `fetch`
        // listener before Workbox does).
        importScripts: ["push-sw.js", "sw-cache-cleanup.js", "offline-shell-sw.js"],
        runtimeCaching: [
            // Cache-first for static assets (fonts, images)
            {
                handler: "CacheFirst",
                options: {
                    cacheName: "static-assets",
                    expiration: {
                        maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
                        maxEntries: 200,
                    },
                },
                urlPattern: /\.(?:png|jpg|jpeg|svg|gif|webp|avif|ico|woff|woff2)$/,
            },
            // Cache-first for JS/CSS bundles (hashed filenames). This now holds
            // every non-shell chunk a session touches, so it is sized for the
            // route chunks of a few deploys rather than a handful of files.
            {
                handler: "CacheFirst",
                options: {
                    cacheName: "bundle-assets",
                    expiration: {
                        maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
                        maxEntries: 400,
                        purgeOnQuotaError: true,
                    },
                },
                urlPattern: /\/assets\/.*\.(?:js|css)$/,
            },
            // No rule for `/api/*`. It used to be NetworkFirst, which copied every
            // auth response (sessions, tokens) into Cache Storage and, after a 10s
            // network stall, answered with a stale session. An unrouted request
            // goes straight to the network with no SW overhead.
            // Navigations are network-ONLY. SSR HTML carries the viewer's
            // dehydrated queries and their RPC token (the root `beforeLoad`
            // context), so a cached page is one user's data on disk — and the
            // old NetworkFirst `navigation-cache` served it, after a 5s stall or
            // offline, to whoever used the device next. When the network fails
            // the answer is the static, precached `offline.html` instead.
            // `public/sw-cache-cleanup.js` deletes the old cache.
            {
                handler: "NetworkOnly",
                options: {
                    precacheFallback: { fallbackURL: OFFLINE_FALLBACK_URL },
                },
                urlPattern: ({ request }) => request.mode === "navigate",
            },
        ],
        skipWaiting: true,
        swDest,
    });

    // Read by `offline-shell-sw.js`. In sw.js itself, so a new shell is a new worker.
    const offlineShell = JSON.stringify({ catalog: appShell.catalog, entry: appShell.entry, revision: appShell.revision, url: OFFLINE_SHELL_URL });

    writeFileSync(swDest, `self.__NEORE_OFFLINE_SHELL__ = ${offlineShell};\n${readFileSync(swDest, "utf8")}`);

    // Workbox wrote sw.js.map for the file without that line: one leading `;` (an empty first line) keeps every mapping on its line.
    const swMap = `${swDest}.map`;

    if (existsSync(swMap)) {
        const map = JSON.parse(readFileSync(swMap, "utf8"));

        writeFileSync(swMap, JSON.stringify({ ...map, mappings: `;${map.mappings}` }));
    }

    /**
     * Workbox reports every over-limit file as a warning. Here that is the
     * intended outcome, not a problem: those chunks are deliberately left to the
     * runtime `bundle-assets` CacheFirst rule.
     *
     * They are separated rather than suppressed. Printing them as warnings
     * trained everyone to skip this block — which is how a stale `globIgnores`
     * entry naming `vendor-heavy-*.js` survived that chunk being renamed to
     * `vendor-diagrams`, with the only signal buried among them.
     */
    const expected = warnings.filter((warning) => warning.includes("won't be precached"));
    const unexpected = warnings.filter((warning) => !warning.includes("won't be precached"));

    for (const warning of expected) {
        console.log(
            `[generate-sw] runtime-cached, not precached: ${warning.replace(", and won't be precached. Configure maximumFileSizeToCacheInBytes to change this limit.", "")}`,
        );
    }

    if (unexpected.length > 0) {
        console.warn("[generate-sw] Warnings:");

        for (const warning of unexpected) {
            console.warn(`  - ${warning}`);
        }
    }

    console.log(`[generate-sw] Generated service worker: ${count} files precached, ${(size / 1024 / 1024).toFixed(2)} MB total`);
} catch (error) {
    console.error("[generate-sw] Failed to generate service worker:", error);
    process.exit(1);
}
