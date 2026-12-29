import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { hasSilentAgent, silentSignIn } from "./silent";

const WITH_AGENT = /^ssh -oBatchMode=yes .*-oIdentityAgent=SSH_AUTH_SOCK -i ~\/\.ssh\/work$/u;
const FULL_PATH = /^"C:\/Windows\/System32\/OpenSSH\/ssh\.exe" -oBatchMode=yes /u;

const helpersLeft = (...values: string[]): string[] | undefined =>
    silentSignIn(
        values.map((value) => {
            return { key: "credential.https://github.com.helper", value };
        }),
        false,
    )
        ?.settings.filter(({ key }) => key.endsWith("helper"))
        .map(({ value }) => value);

describe("the person's own ways to sign in", () => {
    it("keeps the credential helpers that answer or stay silent, and the empty one that takes others back", () => {
        const kept = [
            "",
            "store",
            "store --file /home/me/.secrets",
            "cache --timeout=3600",
            "manager",
            "/usr/local/share/gcm-core/git-credential-manager",
            String.raw`C:/Program\ Files/Git/mingw64/bin/git-credential-manager.exe`,
            "!/opt/homebrew/bin/gh auth git-credential",
            String.raw`!'C:\Program Files\GitHub CLI\gh.exe' auth git-credential`,
            "!glab auth git-credential",
        ];

        expect(helpersLeft(...kept)).toStrictEqual(kept);
    });

    it("leaves out a helper that can open a window, or that nobody can tell not to", () => {
        expect(
            helpersLeft("osxkeychain", "/usr/lib/git-core/git-credential-libsecret", "!op plugin run -- gh auth git-credential", "!f() { ask; }; f", "store; ask", "pass"),
        ).toStrictEqual([]);
    });

    it("takes ssh with its options and no other program", () => {
        const commandOf = (value: string): string | undefined => silentSignIn([{ key: "core.sshcommand", value }], true)?.variables.GIT_SSH_COMMAND;

        expect(commandOf("ssh -i ~/.ssh/work")).toMatch(WITH_AGENT);
        expect(commandOf('"C:/Windows/System32/OpenSSH/ssh.exe"')).toMatch(FULL_PATH);

        for (const other of ["plink -batch", "/opt/ask-ssh", "ssh; ask", "env X=1 ssh"]) {
            expect(commandOf(other), other).toBeUndefined();
        }
    });
});

describe("the agent that holds the keys", () => {
    const root = mkdtempSync(path.join(tmpdir(), "agents-"));

    afterAll(() => {
        rmSync(root, { recursive: true });
    });

    const socketAt = (...parts: string[]): string => {
        const target = path.join(root, ...parts);

        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, "");

        return target;
    };

    it("is used only when it is OpenSSH's own", async () => {
        const own = [socketAt("com.apple.launchd.aB3", "Listeners"), socketAt("ssh-XYZ", "agent.123"), socketAt("run", "ssh-agent.socket")];

        await expect(Promise.all(own.map(async (socket) => await hasSilentAgent(socket, "darwin")))).resolves.toStrictEqual([true, true, true]);

        const manager = socketAt("a-manager", "agent.sock");
        const link = path.join(root, "com.apple.launchd.link", "Listeners");

        mkdirSync(path.dirname(link));
        symlinkSync(manager, link);

        const others = [manager, link, socketAt("keyring", "ssh"), socketAt("gnupg", "S.gpg-agent.ssh"), path.join(root, "missing"), undefined];

        await expect(Promise.all(others.map(async (socket) => await hasSilentAgent(socket, "linux")))).resolves.toStrictEqual(others.map(() => false));
        await expect(hasSilentAgent(own[1], "win32")).resolves.toBe(false);
    });
});
