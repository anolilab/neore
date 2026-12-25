/**
 * The first-party arm: Neore's own agent (`neore-host agent`) started the way the app starts it. The eval registers the agent in a
 * core of its own (the same `device-core` addon, loaded in this plain Node process, with a temporary data folder), approves the run's
 * working copy as its one folder, and asks the core for the spawn plan (`acpSpawnPlanAsync`). The core decides the binary (hashed against
 * the host bundle's manifest), the launch-policy argument, the environment and the first line of standard input. The eval hands that plan
 * to `spawnAgent` (which writes the line before any frame) with one addition: the model and price variables, which the core reserves for
 * itself and so cannot carry, are put into the plan's environment (`routeSettings`).
 *
 * What the eval chooses:
 * - the arms (`arms.ts`): off unless named, and then the agent's environment says so;
 * - the model route: the key and the address as the agent's variables in the core's settings (the key travels in the keys line on
 *   standard input, never the environment; the address stays in the environment), and the model and price (`routeSettings`);
 * - whether the shell is sandboxed. It is whenever this machine can; where it cannot, the eval refuses to start unless
 *   `allowUnconfined` is set, and then records that its commands ran unconfined and its network tier was not enforced;
 * - the network tier of the shell, refused when this machine cannot enforce it.
 *
 * Everything that can stop a run from starting is checked in `prepare`, before any run is paid for: the host bundle, the sandbox and the tier.
 *
 * Cost: the agent reports it itself (`usage_update.cost`) once it knows a price, and the eval gives it one from the route's `price`
 * (US dollars per million tokens, as the agent's `NEORE_AGENT_PRICE`). Nothing is computed here.
 */
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { DeviceCore, DeviceCoreConstructor, NetworkTier, SettingsView } from "../../device/types";
import type { SpawnPlan } from "../types";
import type { ArmName } from "./arms";
import { armEnvironment } from "./arms";
import { agentPath, withLoginPath, withPath } from "./env";
import type { AgentFacts, EvalArm, SpawnContext } from "./runner";
import { removeQuietly } from "./workspace";

export type Provider = "anthropic" | "openai";

export const NETWORK_TIERS: ReadonlyArray<NetworkTier> = ["off", "dependencies", "on"];

export const isNetworkTier = (value: string): value is NetworkTier => (NETWORK_TIERS as ReadonlyArray<string>).includes(value);

/** The model route of the agent under test. A key is never here: `keyEnv` names the variable of THIS process that holds it. */
export interface FirstPartyRoute {
    /** The provider's own address; absent means the provider's default. */
    baseUrl?: string;

    /**
     * US dollars per million tokens a provider's cache serves (`readPerMillion`) and takes (`writePerMillion`). Eval-side only, never sent to the
     * agent: the agent then prices cached tokens at the input rate and calls its cost approximate, and the eval takes the difference off (`cacheCorrection`).
     */
    cachePrice?: { readPerMillion: number; writePerMillion: number };
    keyEnv?: string;
    model: string;
    /** US dollars per million tokens: how the agent computes the cost it reports. */
    price: { inputPerMillion: number; outputPerMillion: number };
    provider: Provider;
}

/** One entry of the agents file for the first-party agent (`live.ts`). */
/** The reasoning efforts the agent offers as a setting (its `effort` option); the default sends none, and that is what an entry without one runs. */
export const EFFORTS = ["low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface FirstPartySpec {
    /** Arms switched on for this agent (`arms.ts`); none by default. */
    arms?: ArmName[];
    /** The agent's reasoning effort, set once through its session option before the first prompt; left out, the agent's own default (no thinking is asked for). */
    effort?: Effort;
    id: string;
    kind: "first-party";
    label?: string;
    route: FirstPartyRoute;
}

/** The variable each provider's key goes under; the agent reads these names (`device-core/src/agent/mod.rs`). */
const KEY_VARIABLE: Record<Provider, string> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };

const BASE_VARIABLE: Record<Provider, string> = { anthropic: "ANTHROPIC_BASE_URL", openai: "OPENAI_BASE_URL" };

/** The key the agent is registered under in the eval's own core; nobody sees this core. */
const FIRST_PARTY_KEY = "neore";

/** The saved command of the first-party agent: the sentinel the core resolves to its own checked binary. */
const SENTINEL_COMMAND = "@neore-host";

const modelRouteName = (route: Pick<FirstPartyRoute, "model" | "provider">): string => `${route.provider}:${route.model}`;

/** The seam to the core: what the arm calls, and what a test can fake. */
export type CoreSeam = Pick<DeviceCore, "acpSpawnPlanAsync" | "acpUpdate" | "settingsUpdate">;

export type CoreLoader = (dataDirectory: string, hostBundle: string | undefined) => CoreSeam;

/** Loads the addon from this package's own `node_modules`, by the path of this file: a bundled run has no `require` of its own to resolve it with. */
export const loadAddonCore: CoreLoader = (dataDirectory, hostBundle) => {
    const resolveFromHere = createRequire(import.meta.url);
    const addon = resolveFromHere("@neore/device-core-node") as { DeviceCore: DeviceCoreConstructor };

    return new addon.DeviceCore(dataDirectory, () => {}, hostBundle);
};

/** Where the host bundle is when nothing names it: the folder `scripts/host-bundle.mjs` writes. */
export const defaultHostBundle = (): string => fileURLToPath(new URL("../../../host-bundle", import.meta.url));

/** The host bundle `environment` names, `EVAL_ACP_HOST_BUNDLE` first and then `NEORE_HOST_BUNDLE`; a blank value names nothing. */
export const hostBundleFrom = (environment: NodeJS.ProcessEnv): string | undefined =>
    [environment.EVAL_ACP_HOST_BUNDLE, environment.NEORE_HOST_BUNDLE].find((value) => value !== undefined && value.trim() !== "");

export interface Endpoint {
    baseUrl: string;
    /** The model's context window in tokens, when the endpoint holds the agent to one (the scripted long session): the agent's `NEORE_AGENT_CONTEXT`, the same for every arm. */
    contextTokens?: number;
    release?: () => void;
}

export interface FirstPartyOptions {
    /** Run without a shell sandbox on a machine that has none ("Require sandbox" off). Never silent: the file records it. */
    allowUnconfined?: boolean;
    /** Arms switched on (`arms.ts`); none by default, and then the agent starts exactly as it did before arms existed. */
    arms?: ReadonlyArray<ArmName>;
    /** The reasoning effort to set on each session (`FirstPartySpec.effort`). */
    effort?: Effort;
    /** The address of the model for one run, instead of the route's own (the scripted model of the dry run). */
    endpoint?: (context: SpawnContext) => Endpoint | Promise<Endpoint>;
    hostBundle?: string;
    id: string;
    /** The key itself, for a test or the dry run; a live run reads it from the variable the route names. */
    key?: string;
    label?: string;
    loadCore?: CoreLoader;
    network?: NetworkTier;
    /** Runs after the arm is closed (stops the scripted model). */
    onClose?: () => Promise<void> | void;
    /** The platform the message about a missing sandbox is worded for; this one by default. */
    platform?: NodeJS.Platform;
    /** How the core's data folder and the start probe's folder are removed; a test replaces it with one that fails. */
    removeFolder?: (folder: string) => void;
    route: FirstPartyRoute;

    /**
     * Gives each run its own address on the route's server: the route's `baseUrl` with `__` and the name of the run's working copy added to its last path part. The metering
     * proxy names a run by that part, so each run of this agent has a tag of its own (as a third-party agent's has) and the proxy's per-run figures can be read for it.
     */
    tagRuns?: boolean;
    /** Where the core's data folder is made; the system's temp folder by default. */
    tempRoot?: string;
    /** The window of the model, in tokens, that a live run tells the agent of (`NEORE_AGENT_CONTEXT`): the declared window of a long-session track (`EVAL_ACP_WINDOW`). */
    windowTokens?: number;
}

/** What the person chose for every first-party arm of a run, apart from the model route (and from what only a test replaces). */
export type FirstPartySettings = Pick<FirstPartyOptions, "allowUnconfined" | "hostBundle" | "loadCore" | "network" | "platform" | "removeFolder" | "tagRuns" | "tempRoot" | "windowTokens">;

export interface FirstPartyArm extends EvalArm {
    /** Registers the agent, applies the shell settings and says what this machine will do. Throws when the agent cannot start as asked. */
    prepare: () => Promise<AgentFacts>;
}

type SettingsFacts = Pick<SettingsView, "dependenciesUnavailable" | "requireShellSandbox" | "sandboxUnavailable" | "shellNetwork">;

const noSandboxMessage = (reason: string, platform: NodeJS.Platform): string =>
    `this machine has no shell sandbox (${reason}). The first-party agent's command tool and the tools that change files refuse every call without one, unless "Require sandbox" is off` +
    `${platform === "win32" ? " (Windows has no sandbox until S1w-b is built, so on Windows that is every run)" : ""}. ` +
    `To run anyway, with the agent's commands UNCONFINED on this machine and the network tier not enforced, set EVAL_ACP_ALLOW_UNCONFINED=1: the baseline file then records it. Use a disposable machine.`;

const endpointHost = (baseUrl: string | undefined): string | null => {
    if (baseUrl === undefined) {
        return null;
    }

    try {
        return new URL(baseUrl).host;
    } catch {
        return null;
    }
};

const json = (value: unknown): string => JSON.stringify(value);

/** What the guard does for each signal it handles: the code the process ends with. */
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Removes `folder` however this process ends that it can be told of (a normal exit, Ctrl-C, SIGTERM, a closed terminal): the core's data
 * folder holds the key the eval set, in its settings file, for the length of the eval. A SIGKILL cannot be caught and leaves it, which is
 * why the folder is in the system's temp folder and named `neore-eval-core-*`. Returns what undoes the guard.
 */
const guardFolder = (folder: string, removeFolder: ((folder: string) => void) | undefined): (() => void) => {
    const remove = (): void => {
        removeQuietly(folder, removeFolder);
    };
    const handlers = Object.entries(SIGNAL_EXIT_CODES).map(([signal, code]) => {
        const handler = (): void => {
            remove();
            // eslint-disable-next-line unicorn/no-process-exit -- the guard's one job is to end the process the way the signal asked, after the folder is removed
            process.exit(code);
        };

        return [signal as keyof typeof SIGNAL_EXIT_CODES, handler] as const;
    });

    process.once("exit", remove);

    for (const [signal, handler] of handlers) {
        process.once(signal, handler);
    }

    return () => {
        process.off("exit", remove);

        for (const [signal, handler] of handlers) {
            process.off(signal, handler);
        }
    };
};

/**
 * The agent's model and price, and where it keeps its saved sessions: settings, not secrets. The core refuses a person's variable named
 * `NEORE_*` (they are Neore's own), so the eval, which plays the part of whoever starts the agent for these, puts them into the plan's
 * environment after the core built it. Nothing else of the plan changes: the binary, the policy argument and the keys line stay the
 * core's. The agent reads the price to work out the dollar cost it reports; the model leads the list it offers and is the one it starts
 * with; the sessions go to a folder inside the eval's own data folder (removed with it), so no run leaves a record in the person's home.
 */
const routeSettings = (route: FirstPartyRoute, arms: ReadonlyArray<ArmName> | undefined, contextTokens: number | undefined, sessionsFolder: string): Record<string, string> => {
    return {
        ...armEnvironment(arms),
        ...(contextTokens !== undefined && { NEORE_AGENT_CONTEXT: String(contextTokens) }),
        NEORE_AGENT_MODEL: modelRouteName(route),
        NEORE_AGENT_PRICE: `${String(route.price.inputPerMillion)},${String(route.price.outputPerMillion)}`,
        NEORE_AGENT_SESSIONS_DIR: sessionsFolder,
    };
};

const TRAILING_SLASH = /\/$/u;

/** The address of one run on the route's server: the route's own with the working copy's name added (`FirstPartyOptions.tagRuns`). */
export const runTagged =
    (baseUrl: string) =>
    (context: SpawnContext): Endpoint => {
        return { baseUrl: `${baseUrl.replace(TRAILING_SLASH, "")}__${path.basename(context.workdir)}` };
    };

/** The arm for the first-party agent. Nothing starts until `prepare` or the first run. */
export const firstPartyArm = (options: FirstPartyOptions, environment: NodeJS.ProcessEnv = process.env): FirstPartyArm => {
    const { route } = options;
    const key = options.key ?? (route.keyEnv === undefined ? undefined : environment[route.keyEnv]);

    // These messages say which field is wrong and never repeat what it holds: a mistake in `keyEnv` may be the key itself.
    if (route.keyEnv !== undefined && options.key === undefined && (key ?? "") === "") {
        throw new Error(`${options.id}: the environment variable that route.keyEnv names is not set`);
    }

    if (route.provider === "anthropic" && (key ?? "") === "") {
        throw new Error(`${options.id}: an anthropic route needs a key (route.keyEnv)`);
    }

    if (route.provider === "openai" && (key ?? "") === "" && route.baseUrl === undefined && options.endpoint === undefined) {
        throw new Error(`${options.id}: an openai route needs a key (route.keyEnv) or an address (route.baseUrl)`);
    }

    const load = options.loadCore ?? loadAddonCore;
    let core: CoreSeam | undefined;
    let dataDirectory: string | undefined;
    let facts: AgentFacts | undefined;
    let unguard: (() => void) | undefined;

    const variable = (name: string, value: string): void => {
        core?.acpUpdate(json({ agentKey: FIRST_PARTY_KEY, name, op: "setEnv", value }));
    };

    /** Starts the agent once with no folder (the core's version probe): it checks the manifest, this machine's binary and its checksum, which `prepare` must not leave to the first paid run. */
    const probeStart = async (bundle: string): Promise<void> => {
        let probe: SpawnPlan;

        try {
            probe = JSON.parse(await (core as CoreSeam).acpSpawnPlanAsync(FIRST_PARTY_KEY, null)) as SpawnPlan;
        } catch (error) {
            throw new Error(`${options.id}: the host bundle at ${bundle} cannot start the agent: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }

        if (probe.scratch) {
            removeQuietly(probe.cwd, options.removeFolder);
        }
    };

    const prepare = async (): Promise<AgentFacts> => {
        if (facts !== undefined) {
            return facts;
        }

        const bundle = options.hostBundle ?? hostBundleFrom(environment) ?? defaultHostBundle();

        if (!existsSync(path.join(bundle, "manifest.json"))) {
            throw new Error(
                `${options.id}: no host bundle at ${bundle} (it needs manifest.json). Build it: node apps/desktop/scripts/host-bundle.mjs build <this machine's target> && node apps/desktop/scripts/host-bundle.mjs manifest --allow-partial, or name a bundle with EVAL_ACP_HOST_BUNDLE`,
            );
        }

        const made = mkdtempSync(path.join(options.tempRoot ?? tmpdir(), "neore-eval-core-"));

        dataDirectory = realpathSync.native(made);
        unguard = guardFolder(dataDirectory, options.removeFolder);
        core = load(dataDirectory, bundle);
        core.acpUpdate(json({ args: ["agent"], command: SENTINEL_COMMAND, key: FIRST_PARTY_KEY, label: options.label ?? options.id, op: "saveAgent" }));

        if (key !== undefined && key !== "") {
            variable(KEY_VARIABLE[route.provider], key);
        }

        if (route.baseUrl !== undefined && options.endpoint === undefined) {
            variable(BASE_VARIABLE[route.provider], route.baseUrl);
        }

        // Sandboxed wherever this machine can; "Require sandbox" goes off only when it cannot and the person said to run anyway.
        const tier = options.network ?? "off";
        let view = JSON.parse(core.settingsUpdate(json({ requireShellSandbox: true, shellNetwork: tier }))) as SettingsFacts;

        if (view.sandboxUnavailable !== null) {
            if (options.allowUnconfined !== true) {
                throw new Error(`${options.id}: ${noSandboxMessage(view.sandboxUnavailable, options.platform ?? process.platform)}`);
            }

            view = JSON.parse(core.settingsUpdate(json({ requireShellSandbox: false }))) as SettingsFacts;
        }

        // A tier this machine cannot enforce would make every shell call fail, and the run would be paid for and recorded as the agent's work.
        if (tier === "dependencies" && view.dependenciesUnavailable !== null) {
            throw new Error(`${options.id}: the network tier "dependencies" cannot be enforced on this machine (${view.dependenciesUnavailable}); use EVAL_ACP_NETWORK=off or on`);
        }

        await probeStart(bundle);

        const sandboxed = view.sandboxUnavailable === null;

        facts = {
            firstParty: {
                arms: [...(options.arms ?? [])],
                endpointHost: endpointHost(route.baseUrl),
                modelRoute: modelRouteName(route),
                priceUsdPerMillion: { input: route.price.inputPerMillion, output: route.price.outputPerMillion },
                shell: {
                    confinement: sandboxed ? "sandboxed" : "unconfined",
                    networkEnforced: sandboxed,
                    networkTier: view.shellNetwork,
                    requireSandbox: view.requireShellSandbox,
                    sandboxUnavailable: view.sandboxUnavailable,
                },
            },
            id: options.id,
            kind: "first-party",
            label: options.label ?? options.id,
        };

        return facts;
    };

    const { cachePrice } = route;

    return {
        ...(cachePrice !== undefined && {
            // The agent priced every cached token at the input rate: the cache served costs `read`, the cache taken costs `write`.
            cacheCorrection: (cache: { creation: number; read: number }): number =>
                (cache.read * (route.price.inputPerMillion - cachePrice.readPerMillion) - cache.creation * (cachePrice.writePerMillion - route.price.inputPerMillion)) / 1_000_000,
        }),
        close: async () => {
            // The core's settings file holds the key the eval set: it goes with the run. A folder that will not go stays guarded, to be tried again at exit.
            if (dataDirectory !== undefined && removeQuietly(dataDirectory, options.removeFolder)) {
                dataDirectory = undefined;
                unguard?.();
                unguard = undefined;
            }

            core = undefined;
            facts = undefined;
            await options.onClose?.();
        },
        describe: () => facts ?? { id: options.id, kind: "first-party", label: options.label ?? options.id },
        ...(options.effort !== undefined && { effort: options.effort }),
        id: options.id,
        kind: "first-party",
        label: options.label ?? options.id,
        prepare,
        spawn: async (context) => {
            await prepare();

            const handle = core as CoreSeam;
            const folder = realpathSync.native(context.workdir);
            const endpoint = await (options.endpoint ?? (options.tagRuns === true && route.baseUrl !== undefined ? runTagged(route.baseUrl) : undefined))?.(context);
            const granted = JSON.parse(handle.acpUpdate(json({ agentKey: FIRST_PARTY_KEY, folder, op: "grant" }))) as {
                consents: { agentKey: string; folderId: string }[];
            };
            const consent = granted.consents.find((entry) => entry.agentKey === FIRST_PARTY_KEY);
            const dispose = (): void => {
                // The next run gets its own working copy and the only approved folder is that one.
                if (consent !== undefined) {
                    try {
                        handle.acpUpdate(json({ agentKey: FIRST_PARTY_KEY, folderId: consent.folderId, op: "revoke" }));
                    } catch {
                        // The core is gone with the arm: nothing is left to withdraw.
                    }
                }

                endpoint?.release?.();
            };

            try {
                if (endpoint !== undefined) {
                    variable(BASE_VARIABLE[route.provider], endpoint.baseUrl);
                }

                const plan = JSON.parse(await handle.acpSpawnPlanAsync(FIRST_PARTY_KEY, folder)) as SpawnPlan;

                if (!plan.firstParty || plan.secretsLine === undefined) {
                    throw new Error(`${options.id}: the core's plan is not the first-party agent's (no firstParty flag or keys line)`);
                }

                // The agent's PATH is built here (`agentPath`): the shell that started the eval may hold a stand-in for a system program, and both the plan's environment and the login PATH the policy reports inherit it.
                const commandPath = agentPath(environment, options.platform);

                return {
                    dispose,
                    plan: {
                        ...plan,
                        args: plan.args.map((argument) => withLoginPath(argument, commandPath)),
                        env: withPath({ ...plan.env, ...routeSettings(route, options.arms, endpoint?.contextTokens ?? options.windowTokens, path.join(dataDirectory as string, "agent-sessions")) }, commandPath),
                    },
                };
            } catch (error) {
                dispose();

                throw error;
            }
        },
    };
};

export { type NetworkTier } from "../../device/types";
