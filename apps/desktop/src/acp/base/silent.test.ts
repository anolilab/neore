import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { hasSilentAgent, silentSignIn } from "./silent";

const WITH_AGENT = /^ssh -oBatchMode=yes .*-oIdentityAgent=SSH_AUTH_SOCK -i ~\/\.ssh\/work$/u;
const ACCEPTED = /^pubkeyaccepted(?:algorithms|keytypes) (?<algorithms>.*)$/mu;
const PKCS11 = /^pkcs11provider (?!none$)/mu;
const FULL_PATH = /^"C:\/Windows\/System32\/OpenSSH\/ssh\.exe" -oBatchMode=yes /u;

const MAC = { env: {}, isAgentSilent: true, platform: "darwin" } as const;

const helpersLeft = (values: string[], surroundings: Parameters<typeof silentSignIn>[1] = MAC, more: Parameters<typeof silentSignIn>[0] = []): string[] | undefined =>
    silentSignIn(
        [
            ...more,
            ...values.map((value) => {
                return { key: "credential.https://github.com.helper", value };
            }),
        ],
        surroundings,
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

        expect(helpersLeft(kept)).toStrictEqual(kept);
    });

    it("leaves out a helper that can open a window, or that nobody can tell not to", () => {
        expect(
            helpersLeft(["osxkeychain", "/usr/lib/git-core/git-credential-libsecret", "!op plugin run -- gh auth git-credential", "!f() { ask; }; f", "store; ask", "pass"]),
        ).toStrictEqual([]);
    });

    it("takes Git Credential Manager on Linux only with a store that opens no window", () => {
        const linux = { env: {}, isAgentSilent: false, platform: "linux" } as const;
        const storeOf = (value: string) => [{ key: "credential.credentialstore", value }];

        expect(helpersLeft(["manager"], linux)).toStrictEqual([]);
        expect(helpersLeft(["manager"], linux, storeOf("secretservice"))).toStrictEqual([]);
        expect(helpersLeft(["manager"], linux, storeOf("cache"))).toStrictEqual(["manager"]);
        expect(helpersLeft(["manager"], linux, storeOf("plaintext"))).toStrictEqual(["manager"]);
        // The variable counts before the setting, as it does for the program itself.
        expect(helpersLeft(["manager"], { ...linux, env: { GCM_CREDENTIAL_STORE: "gpg" } }, storeOf("cache"))).toStrictEqual([]);
    });

    it.skipIf(process.platform === "win32")("offers no key that waits for a touch or a PIN, in the words of the ssh of this computer", () => {
        const command = silentSignIn([], MAC)?.variables.GIT_SSH_COMMAND ?? "";
        // `-G` prints what ssh would do, and connects to nothing.
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- the ssh git would run
        const listed = execFileSync("sh", ["-c", `${command} -F /dev/null -G git@github.com`], { encoding: "utf8" });
        const accepted = ACCEPTED.exec(listed)?.groups?.algorithms ?? "";

        expect(accepted).toContain("ssh-ed25519");
        expect(accepted).not.toContain("sk-");
        expect(listed).not.toMatch(PKCS11);
    });

    it("takes ssh with its options and no other program", () => {
        const commandOf = (value: string): string | undefined => silentSignIn([{ key: "core.sshcommand", value }], MAC)?.variables.GIT_SSH_COMMAND;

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

    it("is never used on Windows, where any program can answer at the name of OpenSSH's own", async () => {
        const names = [String.raw`\\.\pipe\openssh-ssh-agent`, "/home/me/.ssh/agent/s.123", undefined];

        await expect(Promise.all(names.map(async (name) => await hasSilentAgent(name, "win32")))).resolves.toStrictEqual([false, false, false]);
    });

    // It tells agents by where macOS and Linux keep their sockets, and a path of Windows is none of those.
    it.skipIf(process.platform === "win32")("is used only when it is OpenSSH's own", async () => {
        const own = [socketAt("com.apple.launchd.aB3", "Listeners"), socketAt("ssh-XYZ", "agent.123"), socketAt("run", "ssh-agent.socket")];

        await expect(Promise.all(own.map(async (socket) => await hasSilentAgent(socket, "darwin")))).resolves.toStrictEqual([true, true, true]);

        const manager = socketAt("a-manager", "agent.sock");
        const link = path.join(root, "com.apple.launchd.link", "Listeners");

        mkdirSync(path.dirname(link));
        symlinkSync(manager, link);

        const others = [manager, link, socketAt("keyring", "ssh"), socketAt("gnupg", "S.gpg-agent.ssh"), path.join(root, "missing"), undefined];

        await expect(Promise.all(others.map(async (socket) => await hasSilentAgent(socket, "linux")))).resolves.toStrictEqual(others.map(() => false));
    });
});
