/**
 * What the git steps run on the person's computer share: the base environment they run in, and the judgement of whether a repository's own
 * config is one to run git under. Clone, commit and the worktree engine all take them from here, so the rules cannot drift apart.
 */

/** The environment git runs in: the person's own, with `APPIMAGE` (`app-image.ts`) and every `GIT_*` variable dropped (one can move the repository, the work tree or the config) and every way git has of asking for a secret turned off. */
export const gitEnvironment = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    const kept = Object.entries(base).filter(([name]) => name !== "APPIMAGE" && !name.toUpperCase().startsWith("GIT_"));

    // git-lfs has its own HTTP client, which `protocol.allow` does not govern, and a repository's `.lfsconfig` can name any address: the
    // large files stay pointers, so a clone never reaches past the host that was named.
    // `LC_ALL=C` keeps git's messages in English whatever the person's language, because `gitFailure` (clone.ts) reads them.
    return { ...Object.fromEntries(kept), GIT_ASKPASS: "", GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", SSH_ASKPASS: "" };
};

/** Lists the names of every setting git reads, which `withoutConfigHooks` finds the hooks in. */
const SETTING_NAMES = ["config", "--null", "--list", "--name-only"];
const HOOK_COMMAND = /^(hook\..+)\.command$/su;

/**
 * `env` with every hook a config names (`hook.<name>.command`, git 2.54 and later) switched off by its name. `core.hooksPath=` does not reach these, and
 * git 2.54 ignores the switch of a whole event (`hook.<event>.enabled`). They go in as variables, not as `-c`, which ends a name at its first `=`.
 * `list` runs git in the folder the step will run in, with `env`, and gives what it printed; it must throw when git fails, so no step runs with unknown hooks.
 */
export const withoutConfigHooks = async (env: NodeJS.ProcessEnv, list: (args: ReadonlyArray<string>) => Promise<string>): Promise<NodeJS.ProcessEnv> => {
    const settings = await list(SETTING_NAMES);
    const hooks = new Set(settings.split("\0").flatMap((name) => HOOK_COMMAND.exec(name)?.[1] ?? []));
    const before = Number(env.GIT_CONFIG_COUNT ?? 0);
    const switches = [...hooks].flatMap((hook, index) => [
        [`GIT_CONFIG_KEY_${String(before + index)}`, `${hook}.enabled`],
        [`GIT_CONFIG_VALUE_${String(before + index)}`, "false"],
    ]);

    return hooks.size === 0 ? env : { ...env, ...Object.fromEntries(switches), GIT_CONFIG_COUNT: String(before + hooks.size) };
};

/**
 * The settings a repository may hold: what git itself writes, and nothing that names a program or moves where git writes or pushes. The core holds a worktree to a list of
 * its own before a rule answers there (`packages/device-core/src/request_rules/git/keys.rs`); `tests/common/git_settings.json` of that package says of each setting what both do.
 */
const PLAIN_KEYS: ReadonlyArray<RegExp> = [
    /^core\.(?:autocrlf|bare|eol|filemode|ignorecase|logallrefupdates|longpaths|precomposeunicode|repositoryformatversion|safecrlf|symlinks|untrackedcache)$/u,
    /^branch\..+\.(?:description|merge|rebase|remote|vscode-merge-base)$/u,
    /^remote\..+\.(?:fetch|partialclonefilter|promisor|pushurl|tagopt|url)$/u,
    /^submodule\..+\.(?:active|url)$/u,
    /^extensions\.objectformat$/u,
    /^(?:commit|tag)\.gpgsign$/u,
    /^user\.(?:email|name|signingkey)$/u,
    /^(?:fetch\.prune|init\.defaultbranch|lfs\.repositoryformatversion|pull\.(?:ff|rebase)|push\.default|rebase\.autostash)$/u,
];
/** The only values git-lfs writes for how it signs in to a host; it saves them in the repository's own config after a push. */
const LFS_ACCESS = /^lfs\..+\.access$/u;
const LFS_ACCESS_VALUES = new Set(["basic", "negotiate", "none"]);
/** The values git-lfs itself writes for its filter: any other program there is the repository's own. */
const LFS_FILTER = new Map([
    ["filter.lfs.clean", "git-lfs clean -- %f"],
    ["filter.lfs.process", "git-lfs filter-process"],
    ["filter.lfs.required", "true"],
    ["filter.lfs.smudge", "git-lfs smudge -- %f"],
]);

const REMOTE_FETCH = /^remote\..+\.fetch$/u;

/** A fetch mapping that records only under `refs/remotes/`: the place a push records what it sent, so it cannot reach a local branch. */
const mapsIntoTracking = (refspec: string): boolean => {
    const destination = refspec.includes(":") ? refspec.slice(refspec.indexOf(":") + 1) : "refs/remotes/";

    return destination.startsWith("refs/remotes/");
};

const isPlainSetting = (entry: string): boolean => {
    const [key = "", ...value] = entry.split("\n");
    const lowered = key.toLowerCase();
    const lfs = LFS_FILTER.get(lowered);

    if (REMOTE_FETCH.test(lowered)) {
        return mapsIntoTracking(value.join("\n"));
    }

    if (LFS_ACCESS.test(lowered)) {
        return LFS_ACCESS_VALUES.has(value.join("\n"));
    }

    return lfs === undefined ? PLAIN_KEYS.some((pattern) => pattern.test(lowered)) : value.join("\n") === lfs;
};

/**
 * Whether the repository's own config (`git config --local --list -z`) holds only settings that cannot run a program or move
 * where git writes or pushes: a short allowlist, and anything else (a hooks path, a filter, a signing program, an ssh command, a
 * credential helper, an include, a URL rewrite, an alias) makes it not plain. A push address in it is judged separately.
 */
export const settingsArePlain = (listing: string): boolean =>
    listing
        .split("\0")
        .filter((entry) => entry !== "")
        .every((entry) => isPlainSetting(entry));
