// Packaging smoke test: the built shell's bundles exist, the device-execution
// addon loads and answers, and the terminal's PTY library loads. Plain Node, no display, so it runs on all three CI OSes.
// Run after `pnpm --filter @neore/desktop run build`.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = path.join(root, "dist");
const require = createRequire(import.meta.url);

const fail = (message) => {
    console.error(`smoke: ${message}`);
    process.exit(1);
};

const bundles = [
    "boot.cjs",
    "main.cjs",
    "preload.cjs",
    "quick-composer/preload.cjs",
    "device-window/preload.cjs",
    "dictation-window/preload.cjs",
    "dictation-window/dictation.html",
    "dictation-window/dictation.js",
    "dictation-settings-window/preload.cjs",
    "dictation-settings-window/settings.html",
    "dictation-settings-window/settings.js",
    "terminal-host.cjs",
    "terminal-window/preload.cjs",
    "terminal-window/terminal.html",
    "terminal-window/terminal.js",
    "terminal-window/xterm.css",
];

for (const bundle of bundles) {
    if (!existsSync(path.join(dist, bundle))) {
        fail(`missing dist/${bundle}; run the build first`);
    }
}

let DeviceCore;
let processUsage;

try {
    ({ DeviceCore, processUsage } = require("@neore/device-core-node"));
} catch (error) {
    fail(`cannot load @neore/device-core-node: ${error instanceof Error ? error.message : String(error)}`);
}

// node-pty's native binding is picked by platform and arch at load time; a missing one is a silent "no terminal" otherwise.
try {
    require("node-pty");
} catch (error) {
    fail(`cannot load node-pty: ${error instanceof Error ? error.message : String(error)}`);
}

const dataDir = mkdtempSync(path.join(tmpdir(), "neore-smoke-"));

try {
    const core = new DeviceCore(dataDir, () => {});
    const status = JSON.parse(core.status());

    if (!["linux", "macos", "windows"].includes(status.platform)) {
        fail(`status() returned an unexpected platform: ${JSON.stringify(status)}`);
    }

    core.stop();

    // Read from the system's own structures, so a new release of it could change the answer without an error.
    const own = (await processUsage([process.pid], [], [])).find(({ pid }) => pid === process.pid);

    if (own?.ppid !== process.ppid || !(own.cpu > 0) || !(own.memoryKb > 1024)) {
        fail(`processUsage() does not know this process: ${JSON.stringify(own)}`);
    }

    console.log(`smoke: ok (${status.platform}, device-core-node loaded)`);
} catch (error) {
    fail(`device-core-node failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
    rmSync(dataDir, { force: true, recursive: true });
}

// The engine's threads may keep the event loop alive.
process.exit(0);
