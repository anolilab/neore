/**
 * The person's own ways to sign in to a git remote, less those that could put something on the screen: nobody asked for this fetch, so it fails where
 * another would ask. Everything here is of the person's own settings; the repository's never get this far (`handoff/private-git.ts`).
 */
import { realpath } from "node:fs/promises";

import type { Setting, SignIn } from "../handoff/private-git";

const HELPER = /^credential\.(?:.+\.)?helper$/su;

/**
 * The credential helpers that answer from what they have, or not at all. An empty value takes back the helpers named before it. Left out: any other, and
 * the two that belong to a keychain (`osxkeychain`, `libsecret`), where the system itself asks when the item is another program's or the keychain is locked.
 */
const SILENT_HELPERS: ReadonlyArray<RegExp> = [
    /^$/u,
    /^(?:cache|store|wincred)(?:\s+--[^`$;&|<>()]*)?$/u,
    /^!["']?(?:[^"'`$;&|<>]*[\\/])?(?:gh|glab)(?:\.exe)?["']?\s+auth\s+git-credential$/u,
];

/** Git Credential Manager, told to stay silent by `GCM_INTERACTIVE`. */
const MANAGER = /^(?:[^`$;&|<>]*[\\/]git-credential-)?manager(?:-core)?(?:\.exe)?["']?$/u;
/** Its stores on Linux that ask for nothing. The others are the desktop's keyring and GnuPG, which open a window for their passphrase whatever it is told. */
const SILENT_STORES = new Set(["cache", "plaintext"]);

/** The environment and the system a fetch runs in, as far as the way to sign in depends on them. */
interface Surroundings {
    env: NodeJS.ProcessEnv;
    isAgentSilent: boolean;
    platform: NodeJS.Platform;
}

/**
 * The sockets of OpenSSH's own agent, which signs without asking: started by macOS, by `ssh-agent`, or as a service of the login. Others stand at paths of
 * their own (a password manager, GnuPG, a desktop's keyring) and may open a window for each signature.
 */
const SILENT_AGENTS: ReadonlyArray<RegExp> = [
    /\/com\.apple\.launchd\.[^/]+\/Listeners$/u,
    /\/ssh-[^/]+\/agent\.\d+$/u,
    /\/\.ssh\/agent\/[^/]+$/u,
    /\/(?:openssh_agent|ssh-agent(?:\.sock(?:et)?)?)$/u,
];

/** Whether the ssh agent of this login signs without asking. The socket is followed to where it is: a password manager may put a link in its place. */
export const hasSilentAgent = async (socket: string | undefined, platform: NodeJS.Platform): Promise<boolean> => {
    // On Windows the one pipe every agent uses is OpenSSH's own or a password manager's that took its place, and its name does not say which.
    if (socket === undefined || platform === "win32") {
        return false;
    }

    try {
        const found = await realpath(socket);

        return SILENT_AGENTS.some((pattern) => pattern.test(found));
    } catch {
        return false;
    }
};

/** ssh itself, and what the person's setting gives it. Any other program cannot be told not to ask. */
const PLAIN_SSH = /^(?<program>"[^"`$]*[\\/]ssh(?:\.exe)?"|(?:[^\s"'`$;&|<>()]*[\\/])?ssh(?:\.exe)?)(?<options>\s[^`$;&|<>()]*)?$/u;

/**
 * Asks nothing, carries nothing else along and leaves no connection open. ssh takes the first value it is given, so these come before the person's. A key on
 * a security key or a smart card is left out: batch mode does not keep it from waiting for a touch or a PIN. The list of accepted keys goes by its older name,
 * which every ssh knows.
 */
const SSH_OPTIONS = [
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oClearAllForwardings=yes",
    "-oForwardAgent=no",
    "-oControlMaster=no",
    "-oAddKeysToAgent=no",
    "-oPKCS11Provider=none",
    "'-oPubkeyAcceptedKeyTypes=-sk-*,webauthn-sk-*'",
].join(" ");

/** The settings and variables of a fetch that never asks, or `undefined` when the person's ssh is a program that cannot be told so. */
export const silentSignIn = (settings: ReadonlyArray<Setting>, { env, isAgentSilent, platform }: Surroundings): SignIn | undefined => {
    const command = settings.findLast(({ key }) => key === "core.sshcommand")?.value ?? "ssh";
    const { options = "", program } = PLAIN_SSH.exec(command.trim())?.groups ?? {};

    if (program === undefined) {
        return undefined;
    }

    const managerStore = env.GCM_CREDENTIAL_STORE ?? settings.findLast(({ key }) => key === "credential.credentialstore")?.value;
    const isManagerSilent = platform !== "linux" || SILENT_STORES.has(managerStore?.toLowerCase() ?? "");
    const isSilent = (helper: string): boolean => SILENT_HELPERS.some((pattern) => pattern.test(helper)) || (isManagerSilent && MANAGER.test(helper));

    return {
        settings: [
            ...settings.filter(({ key, value }) => key !== "core.sshcommand" && (!HELPER.test(key) || isSilent(value.trim()))),
            { key: "credential.interactive", value: "false" },
        ],
        variables: {
            GCM_INTERACTIVE: "never",
            GIT_SSH_COMMAND: `${program} ${SSH_OPTIONS} -oIdentityAgent=${isAgentSilent ? "SSH_AUTH_SOCK" : "none"}${options}`,
            SSH_ASKPASS_REQUIRE: "never",
        },
    };
};
