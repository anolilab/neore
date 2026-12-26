// mount-probe.mjs: shows whether the container sees a file that the host has just replaced (the reason `check.mjs` writes the hidden tests in place and waits until the container sees them).
//
//   EVAL_CHECK_IMAGE=neore-h2h-check node evals/coding/real/mount-probe.mjs [tries]
//
// For each way of replacing a file it runs, `tries` times: a container reads the file (so that the mount's layer has seen it), the host replaces it, and a second container reads it at once and
// compares its hash with the new text. A wrong or missing read is counted. On the machine that found the problem (colima, virtiofs) "remove and write again" and "rename over" were wrong in 12 to
// 15 of 20 tries, "write in place" and "remove and write again, then wait a second" in none: a file removed and made again was listed and could not be opened, which `go test` reports as
// `[setup failed] open ...: no such file or directory`. Needs docker and the check image; makes and removes a folder under the home folder (the container mounts only there).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const image = process.env.EVAL_CHECK_IMAGE ?? "neore-h2h-check";
const tries = Number(process.argv[2] ?? 20);
const socket = path.join(homedir(), ".colima", "default", "docker.sock");
const env = { ...process.env, DOCKER_HOST: process.env.DOCKER_HOST ?? (existsSync(socket) ? `unix://${socket}` : "") };
const folder = mkdtempSync(path.join(homedir(), ".neore-mount-probe-"));
const target = path.join(folder, "command_prefix_test.go");

const inContainer = (script) =>
    spawnSync(
        "docker",
        [
            "run",
            "--rm",
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "-v",
            `${folder}:${folder}`,
            "-w",
            folder,
            "--entrypoint",
            "sh",
            image,
            "-c",
            script,
        ],
        { encoding: "utf8", env },
    );

const methods = {
    "remove and write again": (text) => {
        rmSync(target);
        writeFileSync(target, text);
    },
    "rename over a new file": (text) => {
        writeFileSync(`${target}.new`, text);
        renameSync(`${target}.new`, target);
    },
    "write in place": (text) => writeFileSync(target, text),
};

try {
    mkdirSync(folder, { recursive: true });

    for (const [name, wait] of [...Object.keys(methods).map((key) => [key, 0]), ["remove and write again, then wait a second", 1000]]) {
        const replace = methods[name] ?? methods["remove and write again"];
        let wrong = 0;

        for (let attempt = 0; attempt < tries; attempt += 1) {
            writeFileSync(target, `package x // old ${String(attempt)}\n`.repeat(100));
            inContainer("cat command_prefix_test.go | head -c 1");

            const text = `package x // new ${name} ${String(attempt)}\n`.repeat(100);

            replace(text);

            if (wait > 0) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
            }

            const result = inContainer("sha256sum command_prefix_test.go");

            if (result.status !== 0 || !result.stdout.startsWith(createHash("sha256").update(text).digest("hex"))) {
                wrong += 1;
            }
        }

        process.stdout.write(`${name.padEnd(42)} wrong or missing reads: ${String(wrong)} of ${String(tries)}\n`);
    }
} finally {
    rmSync(folder, { force: true, recursive: true });
}
