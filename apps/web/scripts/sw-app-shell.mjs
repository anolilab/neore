/**
 * What the service worker keeps of a client build, read from its manifest. Apart from `generate-sw.mjs`, so that it is tested without
 * Workbox and all that loads.
 */
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

/** The default locale's catalog (`DEFAULT_LOCALE` in `src/lib/intl/shared.ts`): the offline shell's fallback catalog. */
const DEFAULT_CATALOG = "src/locales/en/messages.po";

/**
 * The app shell: the client entry and everything it imports STATICALLY, JS and
 * CSS only, plus `OFFLINE_SHELL_CHUNKS`. That is what every page needs before it can render, so it is what
 * an offline start needs; everything else (route chunks, lazy editors, fonts)
 * is runtime-cached by `bundle-assets` / `static-assets` the first time a page
 * actually uses it.
 *
 * Precaching the whole build instead (every file under 2 MiB) made a first
 * visit download ~940 files / ~36 MB in the background, in competition with the
 * page's own lazy chunks, for code most sessions never reach.
 *
 * Lazy chunks an offline start still needs: the desktop shell's offline screen is kept off the web's first load
 * (`__root.tsx`), but it is shown exactly when the network is gone, so it is precached with the shell. PostHog loads
 * after mount (`src/lib/analytics/posthog-client.ts`), and the flags it keeps from the last session gate UI (the code
 * workspace, navigation links), so an offline start needs it too. The consent code loads after mount as well
 * (`src/lib/consent/consent-host.tsx`), and PostHog does not start until it has read the stored choice.
 */
const OFFLINE_SHELL_CHUNKS = ["src/features/connection/components/offline-screen.tsx", "src/lib/consent/consent-island.tsx"];

/**
 * As `OFFLINE_SHELL_CHUNKS`, but only in a build with a PostHog key and host: one without them drops the code that
 * loads PostHog (`src/providers/analytics-provider.tsx`).
 */
const POSTHOG_OFFLINE_SHELL_CHUNKS = ["src/lib/analytics/posthog-js.ts"];

/**
 * @param {string} clientDir
 * @param {Record<string, string | undefined>} env What `vite build` reads: the `.env` files, and the environment over them.
 */
export const readAppShell = (clientDir, env) => {
    const manifestDir = resolve(clientDir, ".vite");
    const manifestSource = readFileSync(resolve(manifestDir, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestSource);

    // Build metadata, not an asset: everything in dist/client is deployed as a
    // public static file, and the manifest maps every source path to its chunk.
    rmSync(manifestDir, { force: true, recursive: true });
    const postHogChunks = env.VITE_POSTHOG_API_KEY && env.VITE_POSTHOG_HOST ? POSTHOG_OFFLINE_SHELL_CHUNKS : [];
    const files = new Set();
    const seen = new Set();
    const entries = [];

    /** @param {string} key */
    const walk = (key) => {
        if (seen.has(key)) {
            return;
        }

        seen.add(key);

        const chunk = manifest[key];

        files.add(chunk.file);

        for (const css of chunk.css ?? []) {
            files.add(css);
        }

        for (const imported of chunk.imports ?? []) {
            walk(imported);
        }
    };

    for (const [key, chunk] of Object.entries(manifest)) {
        if (chunk.isEntry) {
            entries.push(chunk.file);
            walk(key);
        }
    }

    for (const key of [...OFFLINE_SHELL_CHUNKS, ...postHogChunks]) {
        if (!manifest[key]) {
            throw new Error(`${key} is not a chunk in .vite/manifest.json; update OFFLINE_SHELL_CHUNKS or POSTHOG_OFFLINE_SHELL_CHUNKS.`);
        }

        walk(key);
    }

    if (entries.length !== 1) {
        throw new Error(`Expected one entry chunk in .vite/manifest.json, found ${entries.length} — is \`build.manifest\` still enabled?`);
    }

    const catalog = manifest[DEFAULT_CATALOG]?.file;

    return {
        // Kept by `offline-shell-sw.js` on the desktop only, not precached: browsers never start from the shell.
        catalog: catalog && `/${catalog}`,
        // The shell HTML names it; `offline-shell-sw.js` keeps only HTML that does (deploy skew).
        entry: entries[0],
        files: [...files],
        // Any client change renames a chunk, so the manifest's hash names this build's shell HTML. A server-only
        // change keeps the revision: `offline-shell-sw.js` revalidates the kept shell for that.
        revision: createHash("sha256").update(manifestSource).digest("hex").slice(0, 16),
    };
};
