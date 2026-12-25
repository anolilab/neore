/**
 * The PATH the eval hands the first-party agent is built from an allow-list. A shell that started the eval may put a stand-in for a system
 * program first (a guard around the delete command): the agent's sandbox cannot run it, so every command that used it failed.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { agentPath, withLoginPath, withPath } from "./env";
import type { CoreSeam } from "./first-party";
import { firstPartyArm } from "./first-party";
import { loadTasks } from "./tasks";
import { required } from "./test-support";

const folders: string[] = [];

const scratchFolder = (prefix: string): string => {
    const created = mkdtempSync(path.join(tmpdir(), prefix));
    const folder = realpathSync(created);

    folders.push(folder);

    return folder;
};

afterEach(() => {
    for (const folder of folders) {
        rmSync(folder, { force: true, recursive: true });
    }

    folders.length = 0;
});

/** A folder holding the named programs (empty executable files). */
const folderWith = (...programs: string[]): string => {
    const folder = scratchFolder("neore-eval-path-");

    for (const program of programs) {
        const file = path.join(folder, program);

        writeFileSync(file, "#!/bin/sh\n");
        chmodSync(file, 0o755);
    }

    return folder;
};

const { delimiter } = path.posix;

describe.skipIf(process.platform === "win32")("the agent's PATH", () => {
    it("never carries a folder that holds a stand-in for the delete command, even one that also holds a tool the eval needs", () => {
        const standIn = folderWith("rm", "git");
        const tools = folderWith("cargo", "python3");
        const built = agentPath({ PATH: [standIn, tools, "/usr/bin"].join(delimiter) }, "linux").split(delimiter);

        expect(built).not.toContain(standIn);
        expect(built).toContain(tools);
        expect(built.slice(-4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    });

    it("holds the folder of each tool the eval needs once, then the system's folders, and nothing else of the shell's", () => {
        const tools = folderWith("cargo", "rustc", "python3", "git");
        const unrelated = folderWith("some-other-program");
        const built = agentPath({ PATH: [unrelated, tools, tools, "relative/bin"].join(delimiter) }, "linux").split(delimiter);

        expect(built.filter((entry) => entry === tools)).toHaveLength(1);
        expect(built).not.toContain(unrelated);
        expect(built).not.toContain("relative/bin");
        expect(built).toContain(path.dirname(process.execPath));
    });

    it("replaces the PATH of an environment under the name it has, and the login PATH of a policy argument only", () => {
        expect(withPath({ HOME: "/h", PATH: "/old" }, "/new")).toEqual({ HOME: "/h", PATH: "/new" });
        expect(withPath({ Path: "/old" }, "/new")).toEqual({ Path: "/new" });
        expect(withLoginPath(JSON.stringify({ loginPath: "/old", roots: ["/r"] }), "/new")).toBe(JSON.stringify({ loginPath: "/new", roots: ["/r"] }));
        expect(withLoginPath("agent", "/new")).toBe("agent");
        expect(withLoginPath('{"loginPath": 1}', "/new")).toBe('{"loginPath": 1}');
        expect(withLoginPath("not json with loginPath in it", "/new")).toBe("not json with loginPath in it");
    });

    it("hands the agent's plan a PATH without the stand-in's folder, in its environment and in the login PATH its policy reports", async () => {
        const standIn = folderWith("rm");
        const tools = folderWith("cargo");
        const bundle = scratchFolder("neore-eval-bundle-");

        writeFileSync(path.join(bundle, "manifest.json"), "{}");
        mkdirSync(path.join(bundle, "x"));

        const core: CoreSeam = {
            acpSpawnPlanAsync: async (_key, folder) =>
                JSON.stringify({
                    args: ["agent", "--policy", JSON.stringify({ loginPath: `${standIn}${delimiter}${tools}`, roots: [folder] })],
                    command: "/bundle/neore-host",
                    cwd: folder ?? bundle,
                    env: { PATH: `${standIn}${delimiter}${tools}` },
                    firstParty: true,
                    scratch: false,
                    secretNames: [],
                    secrets: {},
                    secretsLine: "{}\n",
                }),
            acpUpdate: () => JSON.stringify({ consents: [{ agentKey: "neore", folderId: "id", folderPath: scratchFolder("neore-eval-work-") }] }),
            settingsUpdate: () => JSON.stringify({ dependenciesUnavailable: null, requireShellSandbox: true, sandboxUnavailable: null, shellNetwork: "off" }),
        };
        const arm = firstPartyArm(
            {
                hostBundle: bundle,
                id: "neore",
                key: "a-planted-test-value",
                loadCore: () => core,
                route: { model: "a-model", price: { inputPerMillion: 3, outputPerMillion: 15 }, provider: "openai" },
                tempRoot: scratchFolder("neore-eval-temp-"),
            },
            { PATH: [standIn, tools].join(delimiter) },
        );
        const workdir = scratchFolder("neore-eval-work-");
        const spawned = await arm.spawn({ run: 1, seed: 1, task: required(loadTasks()[0], "a task"), workdir });
        const policy = JSON.parse(required(spawned.plan.args[2], "the policy argument")) as { loginPath: string };

        expect(spawned.plan.env.PATH).toBe(policy.loginPath);
        expect(spawned.plan.env.PATH?.split(delimiter)).not.toContain(standIn);
        expect(spawned.plan.env.PATH?.split(delimiter)).toContain(tools);

        spawned.dispose();
        await arm.close?.();
    });
});
