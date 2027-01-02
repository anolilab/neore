// Bundles the main process, the two sandboxed preloads and the Quick Composer
// page into `dist/`. The site origin (`NEORE_SITE_URL`), the backend origin the
// main process posts coding-agent output to (`NEORE_BACKEND_URL`) and the gateway origin a
// minted token is handed to the core for (`NEORE_GATEWAY_URL`, optional in a release) are
// baked in at build time: there is no runtime override, and the page cannot choose where
// output or a token goes.
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

const DEFAULT_SITE_URL = "http://localhost:5173";
const DEFAULT_BACKEND_URL = "http://localhost:8788";
const DEFAULT_GATEWAY_URL = "http://localhost:8787";
const release = process.env.NEORE_RELEASE === "1";

if (release && !process.env.NEORE_SITE_URL) {
    throw new Error("NEORE_SITE_URL is required for a release build");
}

if (release && !process.env.NEORE_BACKEND_URL) {
    throw new Error("NEORE_BACKEND_URL is required for a release build");
}

// Prompts, output and tool data ride to the backend: a release posts them over https only.
if (release && new URL(process.env.NEORE_BACKEND_URL).protocol !== "https:") {
    throw new Error("NEORE_BACKEND_URL must be https for a release build");
}

// The gateway's address goes to the core with a minted token: https only in a release. A release without it has no gateway route (the empty value reads as none).
if (release && process.env.NEORE_GATEWAY_URL && new URL(process.env.NEORE_GATEWAY_URL).protocol !== "https:") {
    throw new Error("NEORE_GATEWAY_URL must be https for a release build");
}

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = path.join(root, "dist");

rmSync(dist, { force: true, recursive: true });
mkdirSync(path.join(dist, "quick-composer"), { recursive: true });
mkdirSync(path.join(dist, "device-window"), { recursive: true });
mkdirSync(path.join(dist, "terminal-window"), { recursive: true });
mkdirSync(path.join(dist, "browser-window"), { recursive: true });
mkdirSync(path.join(dist, "recording-window"), { recursive: true });
mkdirSync(path.join(dist, "simulator-window"), { recursive: true });
mkdirSync(path.join(dist, "dictation-window"), { recursive: true });
mkdirSync(path.join(dist, "dictation-settings-window"), { recursive: true });

const common = {
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    // electron-updater is a runtime dependency: electron-builder packs it, esbuild does not inline it.
    external: ["electron", "electron-updater"],
    define: {
        "process.env.NEORE_BACKEND_URL": JSON.stringify(process.env.NEORE_BACKEND_URL ?? DEFAULT_BACKEND_URL),
        "process.env.NEORE_GATEWAY_URL": JSON.stringify(process.env.NEORE_GATEWAY_URL ?? (release ? "" : DEFAULT_GATEWAY_URL)),
        // No default: without the relay's domain the share button is not there (`site.ts#previewDomain`).
        "process.env.NEORE_PREVIEW_DOMAIN": JSON.stringify(process.env.NEORE_PREVIEW_DOMAIN ?? ""),
        "process.env.NEORE_SITE_URL": JSON.stringify(process.env.NEORE_SITE_URL ?? DEFAULT_SITE_URL),
    },
    sourcemap: !release,
    logLevel: "info",
};

/**
 * A sandboxed preload runs with Node's built-ins unavailable, so its only import may be `electron`.
 * esbuild marks the built-ins it leaves alone as external, so any `fs`, `child_process`, … shows up here.
 */
const assertSandboxedPreload = (name, result) => {
    const forbidden = Object.values(result.metafile.outputs)
        .flatMap((output) => output.imports)
        .filter((imported) => imported.external && imported.path !== "electron")
        .map((imported) => imported.path);

    if (forbidden.length > 0) {
        throw new Error(`${name} imports ${[...new Set(forbidden)].join(", ")}; a sandboxed preload may import only "electron"`);
    }
};

const preloadEntries = [
    ["site preload", path.join(root, "src/preload.ts"), path.join(dist, "preload.cjs")],
    ["Quick Composer preload", path.join(root, "src/quick-composer/preload.ts"), path.join(dist, "quick-composer", "preload.cjs")],
    ["device window preload", path.join(root, "src/device/window/preload.ts"), path.join(dist, "device-window", "preload.cjs")],
    ["terminal window preload", path.join(root, "src/terminal/window/preload.ts"), path.join(dist, "terminal-window", "preload.cjs")],
    ["browser controls preload", path.join(root, "src/browser/window/preload.ts"), path.join(dist, "browser-window", "preload.cjs")],
    ["browser picker preload", path.join(root, "src/browser/window/picker-preload.ts"), path.join(dist, "browser-window", "picker-preload.cjs")],
    ["recording window preload", path.join(root, "src/browser/recording/window/preload.ts"), path.join(dist, "recording-window", "preload.cjs")],
    ["simulator window preload", path.join(root, "src/simulator/window/preload.ts"), path.join(dist, "simulator-window", "preload.cjs")],
    ["dictation window preload", path.join(root, "src/dictation/window/preload.ts"), path.join(dist, "dictation-window", "preload.cjs")],
    [
        "dictation settings window preload",
        path.join(root, "src/dictation/settings-window/preload.ts"),
        path.join(dist, "dictation-settings-window", "preload.cjs"),
    ],
];

await esbuild.build({ ...common, entryPoints: [path.join(root, "src/main.ts")], outfile: path.join(dist, "main.cjs") });

// The entry Electron starts (`package.json#main`): it turns on the compile cache, then loads `main.cjs` as its own file.
await esbuild.build({ ...common, external: [...common.external, "./main.cjs"], entryPoints: [path.join(root, "src/boot.ts")], outfile: path.join(dist, "boot.cjs") });

// The terminal host is its own process (an Electron utility process). `node-pty` is native: it stays outside the
// bundle and is loaded from node_modules by the host, on the first spawn.
await esbuild.build({
    ...common,
    external: [...common.external, "node-pty"],
    entryPoints: [path.join(root, "src/terminal/host-main.ts")],
    outfile: path.join(dist, "terminal-host.cjs"),
});

for (const [name, entryPoint, outfile] of preloadEntries) {
    assertSandboxedPreload(name, await esbuild.build({ ...common, entryPoints: [entryPoint], outfile, metafile: true }));
}

// The Quick Composer page is plain HTML/JS: copied, not bundled.
for (const file of ["index.html", "quick-composer.css", "quick-composer.js"]) {
    copyFileSync(path.join(root, "src/quick-composer", file), path.join(dist, "quick-composer", file));
}

// The local device window's page: a classic script (no module scripts from file://). Its sandboxed
// preload is built with the others above. The page and its stylesheet are copied as they are.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/device/window/device.ts")],
    outfile: path.join(dist, "device-window", "device.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["device.html", "device.css"]) {
    copyFileSync(path.join(root, "src/device/window", file), path.join(dist, "device-window", file));
}

// The local terminal window's page, built like the device window's. The emulator's stylesheet is copied beside it.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/terminal/window/terminal.ts")],
    outfile: path.join(dist, "terminal-window", "terminal.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["terminal.html", "terminal.css"]) {
    copyFileSync(path.join(root, "src/terminal/window", file), path.join(dist, "terminal-window", file));
}

copyFileSync(
    path.join(path.dirname(createRequire(import.meta.url).resolve("@xterm/xterm/package.json")), "css", "xterm.css"),
    path.join(dist, "terminal-window", "xterm.css"),
);

// The browser panel's controls, built like the device window's.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/browser/window/browser.ts")],
    outfile: path.join(dist, "browser-window", "browser.js"),
    sourcemap: !release,
    logLevel: "info",
});

await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/browser/window/picker.ts")],
    outfile: path.join(dist, "browser-window", "picker.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["browser.html", "browser.css", "picker.html", "picker.css"]) {
    copyFileSync(path.join(root, "src/browser/window", file), path.join(dist, "browser-window", file));
}

// The window that shows a recording of the browser panel, built the same way.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/browser/recording/window/player.ts")],
    outfile: path.join(dist, "recording-window", "player.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["player.html", "player.css"]) {
    copyFileSync(path.join(root, "src/browser/recording/window", file), path.join(dist, "recording-window", file));
}

// The simulator window's page, built like the device window's.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/simulator/window/simulator.ts")],
    outfile: path.join(dist, "simulator-window", "simulator.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["simulator.html", "simulator.css"]) {
    copyFileSync(path.join(root, "src/simulator/window", file), path.join(dist, "simulator-window", file));
}

// The dictation window's page: a classic script too, bundled the same way.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/dictation/window/dictation.ts")],
    outfile: path.join(dist, "dictation-window", "dictation.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["dictation.html", "dictation.css"]) {
    copyFileSync(path.join(root, "src/dictation/window", file), path.join(dist, "dictation-window", file));
}

// The dictation settings window's page, built the same way.
await esbuild.build({
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    entryPoints: [path.join(root, "src/dictation/settings-window/settings.ts")],
    outfile: path.join(dist, "dictation-settings-window", "settings.js"),
    sourcemap: !release,
    logLevel: "info",
});

for (const file of ["settings.html", "settings.css"]) {
    copyFileSync(path.join(root, "src/dictation/settings-window", file), path.join(dist, "dictation-settings-window", file));
}

for (const file of ["icon.png", "icon-recording.png"]) {
    copyFileSync(path.join(root, "assets", file), path.join(dist, file));
}
