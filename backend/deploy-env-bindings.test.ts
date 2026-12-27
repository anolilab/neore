/**
 * The deploy must bind every env var the backend refuses to serve without.
 *
 * `lib/env-validation.ts` runs `assertEnv()` on EVERY request (see the
 * `app.use("*")` hook in `http.ts`) and picks the strict schema whenever
 * `ENVIRONMENT !== "development"` — which is both deployed stages. Most fields
 * in that schema are a bare `z.string()`, so an ABSENT key fails validation
 * while an EMPTY one passes.
 *
 * That asymmetry is the whole problem. Thirty of the forty required keys were
 * never bound, and the failure mode is not a failed deploy: the Worker uploads,
 * reports success, and then answers 500 "Environment validation failed" to every
 * request including the health check. Nothing in the deploy path looks at the
 * schema, so nothing could have caught it.
 *
 * `alchemy.run.ts` now derives the binding list from `REQUIRED_ENV_KEYS` rather
 * than a hand-copy, which closes half of it. The half left open is the workflow:
 * a value only reaches `process.env` in CI if `deploy.yml` puts it there, so
 * adding a field to `toolApiEnvSchema` still silently breaks production unless
 * someone remembers this second file. This test is that memory.
 *
 * Cheap on purpose — two committed files, no build, no network.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { GATEWAY_CRONS } from "../services/llm-gateway/src/crons";
import lunoraConfig from "./lunora.config";
import { OPTIONAL_ENV_KEYS, REQUIRED_ENV_KEYS } from "./lunora/lib/env-validation";
import { documentExtractions } from "./lunora/queues";

const REPO_ROOT = join(import.meta.dirname, "..");

const alchemyScript = readFileSync(join(REPO_ROOT, "alchemy.run.ts"), "utf8");
const deployWorkflow = readFileSync(join(REPO_ROOT, ".github/workflows/deploy.yml"), "utf8");
const sourceMapScript = readFileSync(join(REPO_ROOT, "scripts/upload-web-sourcemaps.sh"), "utf8");

/** An indented `KEY: value` line, matched after its indentation is trimmed. */
const ENV_KEY_LINE = /^([A-Z][A-Z0-9_]*):\s/u;
const INDENTED = /^\s/u;
const GITHUB_TOKEN_FROM_ACTIONS_SECRET = /GITHUB_TOKEN:\s*"\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}"/u;
/** Every line of alchemy.run.ts with its indentation trimmed. */
const bindingLines = alchemyScript.split("\n").map((line) => line.trim());

const NAMED_WITH_STAGE = /\(stage === "production" \? name : `\$\{name\}-\$\{stage\}`\)/u;
const PINNED_SHA256 = /sha256="[\da-f]{64}"/u;
const ACCESS_ENABLED_FROM_VARIABLE = /^ +ACCESS_ENABLED: "\$\{\{ vars\.ACCESS_ENABLED \}\}"$/mu;
const GATEWAY_BACKEND_ORIGIN = /LUNORA_URL:\s*requireEnv\("BACKEND_PUBLIC_ORIGIN"\)/u;
const IDENTITY_MEMO_OFF = /LUNORA_IDENTITY_CACHE_MS: "0"/u;
// Production only: the gateway passes its crons when the stage is production.
const GATEWAY_CRONS_PASSED = /crons: stage === "production" \? \[\.\.\.GATEWAY_CRONS\] : \[\]/u;

/** `wrangler.jsonc` with its comments stripped (string contents kept), as `deploy-bindings.test.ts` reads it. */
const readJsonc = (path: string): unknown =>
    JSON.parse(readFileSync(path, "utf8").replaceAll(/"(?:[^"\\]|\\.)*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (match) => (match.startsWith('"') ? match : "")));

/**
 * Keys the deploy computes rather than reads, or reads under another name.
 *
 * Each one is aliased deliberately and the alias is load-bearing:
 * `SITE_URL` is fed from the same secret the app is BUILT with, because the app
 * and the backend disagreeing about the origin fails silently (every bearer
 * token verifies as anonymous). `ENVIRONMENT` is derived from the stage. Add to
 * this map only with a reason of that kind.
 */
const DERIVED_OR_ALIASED: Record<string, string> = {
    ENVIRONMENT: "derived from the Alchemy stage",
    SITE_URL: "fed from VITE_SITE_URL, the value the app is built with",
};

/**
 * Optional keys the workflow deliberately does NOT feed, each with its reason.
 *
 * `optionalEnvPassthrough` binds an optional key only when the deploy step's
 * environment has a value, so a key missing from deploy.yml can never be
 * turned on — Web Push shipped that way. Keys bound explicitly in
 * alchemy.run.ts are recognised on their own and need no entry here.
 */
const OPTIONAL_NOT_FED: Record<string, string> = {
    BROWSERBASE_API_KEY: "dead: the browser tool runs on the browser-renderer worker only",
    BROWSERBASE_PROJECT_ID: "dead: the browser tool runs on the browser-renderer worker only",
};

/** Env keys declared on the Alchemy deploy step. */
const workflowEnvKeys = (): Set<string> => {
    const stepStart = deployWorkflow.indexOf('id: "alchemy"');

    expect(stepStart, 'deploy.yml no longer has a step with id "alchemy"').toBeGreaterThan(-1);

    const stepEnd = deployWorkflow.indexOf("run: |", stepStart);
    const block = deployWorkflow.slice(stepStart, stepEnd);

    // Line by line rather than one multiline `^\s+KEY:` pattern, whose leading
    // `\s+` can backtrack across line breaks.
    return new Set(
        block
            .split("\n")
            .filter((line) => INDENTED.test(line))
            .map((line) => ENV_KEY_LINE.exec(line.trimStart())?.[1])
            .filter((key): key is string => key !== undefined),
    );
};

describe("deploy env bindings", () => {
    it("binds the required-env pass-through on the backend Worker", () => {
        // The spread is what turns REQUIRED_ENV_KEYS into actual bindings. Without
        // it the import is dead code and the outage is back.
        expect(alchemyScript).toContain("...requiredEnvPassthrough");
        expect(alchemyScript).toContain("REQUIRED_ENV_KEYS.map");
    });

    // Without it the backend cannot tell where the people behind the web Worker are, and an organization's address rule refuses them all.
    it("gives the web Worker the key it signs visitors' addresses with, never the secret it comes from", () => {
        expect(bindingLines).toContain('CLIENT_ADDRESS_KEY: secret(await clientAddressKey(requireEnv("LLM_GATEWAY_SIGNING_SECRET"))),');
    });

    it.each(REQUIRED_ENV_KEYS)("passes %s to the deploy step", (key) => {
        if (key in DERIVED_OR_ALIASED) {
            return;
        }

        expect(
            workflowEnvKeys(),
            `${key} is required by the production env schema but .github/workflows/deploy.yml never sets it, so it reaches the Worker as ABSENT and every request 500s`,
        ).toContain(key);
    });

    it.each(OPTIONAL_ENV_KEYS)("lets the deploy turn on optional %s", (key) => {
        if (Object.hasOwn(OPTIONAL_NOT_FED, key) || bindingLines.some((line) => line.startsWith(`${key}: `))) {
            return;
        }

        expect(
            workflowEnvKeys(),
            `${key} is an optional backend key, but .github/workflows/deploy.yml never sets it, so optionalEnvPassthrough never sees a value and the feature can never be enabled on a deploy`,
        ).toContain(key);
    });

    it("keeps OPTIONAL_NOT_FED honest", () => {
        // A stale entry would silently exempt a key that later comes back.
        for (const key of Object.keys(OPTIONAL_NOT_FED)) {
            expect(OPTIONAL_ENV_KEYS).toContain(key);
            expect(workflowEnvKeys()).not.toContain(key);
        }
    });

    it("never sources the tool GITHUB_TOKEN from the reserved Actions secret", () => {
        // `secrets.GITHUB_TOKEN` is the workflow's own ephemeral token. Binding it
        // would ship a credential into the Worker that expires minutes later, and
        // GitHub will not let a real secret be stored under that name anyway.
        expect(deployWorkflow).not.toMatch(GITHUB_TOKEN_FROM_ACTIONS_SECRET);
    });

    it.each(["BACKEND_PUBLIC_ORIGIN", "BETTER_AUTH_SECRET", "ENCRYPTION_KEY", "LUNORA_ADMIN_TOKEN", "LUNORA_RELAY_SECRET", "STORAGE_SIGNING_SECRET"])(
        "keeps %s in the up-front guard and in the workflow",
        (name) => {
            // Checked before anything is built or created; a blank auth secret deploys
            // a working-looking app with forgeable sessions.
            expect(alchemyScript).toContain(`"${name}",`);
            expect(workflowEnvKeys()).toContain(name);
        },
    );

    it("does not ask for ALCHEMY_PASSWORD any more", () => {
        // Alchemy 0.x encrypted its R2 state file with it. Alchemy 2's state store keeps
        // its own key in the account's Secrets Store.
        expect(alchemyScript).not.toContain("ALCHEMY_PASSWORD");
        expect(workflowEnvKeys()).not.toContain("ALCHEMY_PASSWORD");
    });

    it("does not double-prefix the gateway's ALLOWED_ORIGINS", () => {
        // `website.url` is already `https://…`; `https://${website.url}` produced
        // an origin that could never match a request's Origin header, CORS-
        // rejecting every browser call to the gateway.
        // eslint-disable-next-line no-template-curly-in-string -- the needle IS template-literal source text searched for in alchemy.run.ts
        expect(alchemyScript).not.toContain("`https://${website.url}");
    });

    /**
     * The sibling Workers are SERVICE BINDINGS, declared once in
     * `backend/lunora.config.ts`. Lunora derives the binding name
     * (`SERVICE_<KEY>`) and writes it into `backend/wrangler.jsonc`, which is
     * what dev runs on; Alchemy, which deploys, does not read that file — so the
     * same names must be bound in alchemy.run.ts by hand, or every call fails at
     * runtime naming a binding that a green deploy never created.
     */
    const SERVICES = [
        { key: "browserRenderer", private: true, worker: "BrowserRenderer" },
        // Deployed only where `DOCUMENT_JOBS_ENABLED` is set; unbound, the backend reads every document with `documentParser`.
        { key: "documentJobs", private: true, worker: "DocumentJobs" },
        { key: "documentParser", private: true, worker: "DocumentParser" },
        { key: "llmGateway", private: false, worker: "gateway" },
        { key: "nsfwChecker", private: true, worker: "NsfwChecker" },
        // Deployed only where a preview domain is set up, and then bound by its control entrypoint.
        { key: "previewRelay", private: false, worker: "previewRelay" },
    ] as const;

    const bindingName = (key: string): string => `SERVICE_${key.replaceAll(/(?<=[a-z0-9])(?=[A-Z])/gu, "_").toUpperCase()}`;

    const backendWrangler = readJsonc(join(REPO_ROOT, "backend/wrangler.jsonc")) as {
        services?: { binding: string; entrypoint?: string; service: string }[];
    };
    /** The `services[]` entries Lunora's reconcile owns (and would rewrite). */
    const lunoraOwnedServices = (
        JSON.parse(readFileSync(join(REPO_ROOT, "backend/package.json"), "utf8")) as { lunora?: { services?: { services?: string[] } } }
    ).lunora?.services?.services;

    it("declares exactly the services the backend calls", () => {
        // `embeddings` is deliberately absent: nothing in the backend calls it.
        const byName = (a: string, b: string): number => a.localeCompare(b);

        expect(Object.keys(lunoraConfig.services).toSorted(byName)).toEqual(SERVICES.map((service) => service.key).toSorted(byName));
    });

    it.each(SERVICES)("binds $key as a service binding on both the dev and the deploy side", ({ key, worker }) => {
        const binding = bindingName(key);
        const { entrypoint } = lunoraConfig.services[key] as { dir: string; entrypoint?: string };
        const wranglerEntry = backendWrangler.services?.find((entry) => entry.binding === binding);

        // Dev: Lunora's reconcile wrote it (run `lunora dev` / `pnpm run prepare:deploy` after editing lunora.config.ts).
        expect(wranglerEntry, `backend/wrangler.jsonc has no services[] entry for ${binding}`).toBeDefined();
        expect(wranglerEntry?.entrypoint).toBe(entrypoint);

        // Deploy: the same name, on the backend Worker, pointing at the same Worker (and entrypoint).
        const deployed = entrypoint === undefined ? `${binding}: ${worker},` : `${binding}: Cloudflare.WorkerEntrypoint(${worker}, "${entrypoint}"),`;

        expect(bindingLines).toContain(deployed);
    });

    it.each(SERVICES.filter((service) => service.private))("keeps $key private, with no URL or signing secret left behind", ({ key, worker }) => {
        const declared = lunoraConfig.services[key] as { dir: string };
        const serviceWrangler = readJsonc(join(REPO_ROOT, "backend", declared.dir, "wrangler.jsonc")) as { workers_dev?: boolean };
        const prefix = bindingName(key).replace("SERVICE_", "");
        const workerStart = alchemyScript.indexOf(`export const ${worker} = Cloudflare.Worker(`);
        const workerBlock = alchemyScript.slice(workerStart, alchemyScript.indexOf("\n});", workerStart));

        // No public URL on either side — wrangler for dev/`lunora doctor`, Alchemy for the deploy.
        expect(serviceWrangler.workers_dev).toBe(false);
        expect(workerStart).toBeGreaterThan(-1);

        if (key === "documentJobs") {
            // The one exception: a staging-only placement probe gives it a workers.dev URL, which `documentJobsProbe` makes false on production and
            // wherever the Worker itself is off.
            expect(workerBlock).toContain("workersDev: documentJobsProbe,");
            expect(alchemyScript).toContain(
                'const documentJobsProbe = documentJobsEnabled && stage !== "production" && process.env.DOCUMENT_JOBS_PROBE === "true";',
            );
        } else {
            expect(workerBlock).toContain("workersDev: false,");
        }

        // The binding is the auth: the old per-service HMAC secret and URL are gone everywhere.
        for (const dead of [`${prefix}_SIGNING_SECRET`, `${prefix}_URL`]) {
            expect(alchemyScript).not.toContain(dead);
            expect(workflowEnvKeys()).not.toContain(dead);
            expect([...REQUIRED_ENV_KEYS, ...OPTIONAL_ENV_KEYS]).not.toContain(dead);
        }
    });

    // Production gets none of the container-backed reader until its EU placement is checked on staging: every piece rides the one switch.
    it("binds the document-jobs service, its queue and its consumer only where DOCUMENT_JOBS_ENABLED is set", () => {
        const spread = alchemyScript.indexOf("...(documentJobsEnabled\n");

        expect(spread).toBeGreaterThan(-1);
        expect(alchemyScript.slice(spread, spread + 250)).toContain("SERVICE_DOCUMENT_JOBS: DocumentJobs,");
        expect(alchemyScript.slice(spread, spread + 250)).toContain("QUEUE_DOCUMENT_EXTRACTIONS: DocumentExtractions,");

        const enabled = alchemyScript.indexOf("if (documentJobsEnabled) {");
        const block = alchemyScript.slice(enabled, alchemyScript.indexOf("\n        }", enabled));

        expect(block).toContain('Cloudflare.Queues.Consumer("document-extractions-consumer"');
        expect(block).toContain("yield* DocumentJobs;");
        // The queue the Worker is bound to is the one the backend declares, under the deploy's stage rule.
        expect(alchemyScript).toContain(`Cloudflare.Queues.Queue("document-extractions", { name: named("${documentExtractions.name}") })`);
    });

    // The first switch is a variable that could be set for every environment at once; this one is the owner's word that the EU check passed.
    it("refuses a production deploy of the document-jobs Worker unless DOCUMENT_JOBS_EU_VERIFIED says its EU placement was checked", () => {
        expect(alchemyScript).toContain('const documentJobsEuVerified = process.env.DOCUMENT_JOBS_EU_VERIFIED === "true";');
        expect(alchemyScript).toContain('if (documentJobsEnabled && stage === "production" && !documentJobsEuVerified && !destroying) {');

        // The guard stands before anything of the Worker is declared, and both workflows pass the variable (the deploy-bundle test pins the rest).
        expect(alchemyScript.indexOf("!documentJobsEuVerified")).toBeLessThan(alchemyScript.indexOf("export const DocumentJobs = "));
        // eslint-disable-next-line no-template-curly-in-string -- the needle is a GitHub Actions expression
        const needle = 'DOCUMENT_JOBS_EU_VERIFIED: "${{ vars.DOCUMENT_JOBS_EU_VERIFIED }}"';

        expect(deployWorkflow).toContain(needle);
        expect(readFileSync(join(REPO_ROOT, ".github/workflows/drift.yml"), "utf8")).toContain(needle);
    });

    it("refuses to deploy the document-jobs Worker without its secret", () => {
        expect(alchemyScript).toContain('if (documentJobsEnabled && documentJobsSecret === "" && !destroying) {');
    });

    it("binds the gateway's InternalApi entrypoint, never its public fetch handler", () => {
        // The gateway is public (the browser posts to `/v1/*`); its `/internal/*`
        // routes answer only the `InternalApi` entrypoint, which no route serves.
        // `rpc: false` keeps the binding a plain `fetch`: typed as an RPC service
        // it would drag the gateway's sources into every consumer's tsc.
        expect(lunoraConfig.services.llmGateway).toEqual({ dir: "../services/llm-gateway", entrypoint: "InternalApi", rpc: false });
        expect(backendWrangler.services?.find((entry) => entry.binding === "SERVICE_LLM_GATEWAY")?.entrypoint).toBe("InternalApi");
        expect(lunoraOwnedServices).toContain("SERVICE_LLM_GATEWAY");
        expect(lunoraOwnedServices).toContain("SERVICE_PREVIEW_RELAY");
        expect(bindingLines).not.toContain("SERVICE_LLM_GATEWAY: gateway,");
    });

    it("keeps LLM_GATEWAY_SIGNING_SECRET on both ends for the gateway -> backend direction", () => {
        // Chunk polling, usage reports, key validation and stream tokens are still
        // HMAC-signed with it; only backend -> gateway moved to the binding.
        const binding = 'secret(requireEnv("LLM_GATEWAY_SIGNING_SECRET"))';

        expect(workflowEnvKeys()).toContain("LLM_GATEWAY_SIGNING_SECRET");
        expect(bindingLines).toContain(`SIGNING_SECRET: ${binding},`);
        expect(bindingLines).toContain(`LLM_GATEWAY_SIGNING_SECRET: ${binding},`);
        // The backend has no gateway URL any more: it has the binding.
        expect(bindingLines.some((line) => line.startsWith("LLM_GATEWAY_URL:"))).toBe(false);
    });

    it("does not deploy the uncalled embeddings Worker, and gives it no bindings or secrets", () => {
        // Nothing calls it. Declaring it would deploy a Worker with no caller, and a
        // binding, a URL or a secret for it would be dead config.
        expect(alchemyScript).not.toContain("export const embeddingsWorker");
        expect(backendWrangler.services?.some((entry) => entry.service === "embeddings")).toBe(false);

        for (const dead of ["EMBEDDINGS_WORKER_SIGNING_SECRET", "EMBEDDINGS_WORKER_URL"]) {
            expect(alchemyScript).not.toContain(dead);
            expect(workflowEnvKeys()).not.toContain(dead);
        }
    });

    it("runs crons in production only, so a preview has no scheduled traffic", () => {
        expect(alchemyScript).toContain('crons: stage === "production" ? [...backendBindings.crons] : []');
        expect(alchemyScript).toContain('crons: stage === "production" ? [...GATEWAY_CRONS] : []');
    });

    it("gives the gateway the backend origin it forwards to", () => {
        // Without it `/v1/chat` answers 500 "Gateway not configured" — and the
        // browser reaches the backend only through this worker.
        expect(alchemyScript).toMatch(GATEWAY_BACKEND_ORIGIN);
    });

    it("runs the gateway in production mode on every deployed stage", () => {
        const start = alchemyScript.indexOf("const llmGatewayEnv");
        const gatewayEnv = alchemyScript.slice(start, alchemyScript.indexOf('Cloudflare.Worker("llm-gateway"', start));
        const wrangler = readJsonc(join(REPO_ROOT, "services/llm-gateway/wrangler.jsonc")) as { env: { preview: { vars: { NODE_ENV: string } } } };

        expect(gatewayEnv).toContain('NODE_ENV: "production"');
        expect(gatewayEnv).not.toContain(': "development"');
        expect(wrangler.env.preview.vars.NODE_ENV).toBe("production");
    });

    it("turns Lunora's identity memo off on the backend", () => {
        // The memo keys on the auth headers only, not the path, so with a cache window
        // an API key resolved on /api/v1 is reused on a route that ignores it.
        expect(alchemyScript).toMatch(IDENTITY_MEMO_OFF);
    });

    it("deploys the gateway crons wrangler.jsonc runs in dev", () => {
        // Alchemy does not read wrangler.jsonc: without `crons` the pricing refresh,
        // usage aggregation and circuit-breaker reset never fire in production.
        const wrangler = readJsonc(join(REPO_ROOT, "services/llm-gateway/wrangler.jsonc")) as { triggers?: { crons?: string[] } };

        const byText = (a: string, b: string): number => a.localeCompare(b);

        expect(wrangler.triggers?.crons?.toSorted(byText)).toStrictEqual(GATEWAY_CRONS.toSorted(byText));
        expect(alchemyScript).toMatch(GATEWAY_CRONS_PASSED);
    });

    // The deploy workflow knows the Worker URLs before the build from the stage and the
    // account's workers.dev subdomain; alchemy.run.ts names the Workers. The two
    // must agree, or the app is built against hostnames nothing serves.
    describe("stages", () => {
        const originsStep = deployWorkflow.slice(
            deployWorkflow.indexOf('name: "Resolve the origins"'),
            deployWorkflow.indexOf('name: "Setup Rust Worker toolchain"'),
        );

        it("suffixes every non-production name with the stage, and the backend strips it from its queues", () => {
            expect(alchemyScript).toMatch(NAMED_WITH_STAGE);
            expect(alchemyScript).toContain('STAGE: stage === "production" ? "" : stage');
        });

        it.each([
            ["site", "neore-chat"],
            ["backend", "neore-backend"],
            ["gateway", "llm-gateway"],
        ])("derives the %s workers.dev origin from the name alchemy.run.ts gives that Worker (%s)", (key, workerName) => {
            expect(originsStep).toContain(`${key}="https://${workerName}-\${STAGE}.\${WORKERS_DEV_SUBDOMAIN}.workers.dev"`);
            expect(alchemyScript).toContain(`named("${workerName}")`);
        });

        it("puts Access in front of the web Worker only, opt-in, and never in production", () => {
            expect(alchemyScript).toContain('const accessEnabled = stage !== "production" && process.env.ACCESS_ENABLED === "true";');
            expect(alchemyScript.split("...(accessEnabled ?")).toHaveLength(2);
            expect(deployWorkflow).toMatch(ACCESS_ENABLED_FROM_VARIABLE);
        });

        it("uploads the web source maps to PostHog before it deletes them, after the build and ahead of the deploy", () => {
            const build = deployWorkflow.indexOf("pnpm --dir apps/web build");
            const upload = deployWorkflow.indexOf("bash scripts/upload-web-sourcemaps.sh");
            const deploy = deployWorkflow.indexOf('name: "Deploy all Cloudflare Workers via Alchemy"');

            expect(build).toBeGreaterThan(-1);
            expect(upload).toBeGreaterThan(build);
            expect(upload).toBeLessThan(deploy);
            // Pinned with its checksum, deleted whether or not the upload ran: the delete is the
            // script's last command, outside the upload's branches.
            expect(sourceMapScript).toMatch(PINNED_SHA256);
            expect(sourceMapScript.trimEnd().endsWith("find apps/web/dist -name '*.map' -delete")).toBe(true);
        });

        it("builds the app and deploys the backend against the same origins", () => {
            // Anchored: `SITE_URL` alone is also the tail of `VITE_SITE_URL`.
            for (const [name, output] of [
                ["VITE_LUNORA_URL", "backend"],
                ["BACKEND_PUBLIC_ORIGIN", "backend"],
                ["VITE_LLM_GATEWAY_URL", "gateway"],
                ["LLM_GATEWAY_URL", "gateway"],
                ["VITE_SITE_URL", "site"],
                ["SITE_URL", "site"],
            ] as const) {
                expect(deployWorkflow).toMatch(new RegExp(String.raw`^\s+${name}: "\$\{\{ steps\.origins\.outputs\.${output} \}\}"$`, "mu"));
            }
        });
    });
});

describe("Worker-to-Worker fetch over workers.dev", () => {
    // Without the flag the runtime answers a fetch to another Worker of the same account
    // on workers.dev with a 404 ("error code: 1042"): the auth proxy and the gateway's
    // calls back to the backend failed in milliseconds. Both callers need it.
    it("is set on the Workers that call the backend by its public URL", () => {
        const website = alchemyScript.slice(alchemyScript.indexOf('Cloudflare.Worker("website"'));
        const gateway = alchemyScript.slice(alchemyScript.indexOf('Cloudflare.Worker("llm-gateway"'));

        expect(website.slice(0, website.indexOf("name: named")).includes("global_fetch_strictly_public")).toBe(true);
        expect(gateway.slice(0, gateway.indexOf("name: named")).includes("global_fetch_strictly_public")).toBe(true);
    });

    // The jobs queue and the scheduler dispatch to the backend's own public URL.
    it("is set on the backend, which dispatches its queued jobs to itself", () => {
        const backend = alchemyScript.slice(alchemyScript.indexOf('Cloudflare.Worker("neore-backend"'));

        expect(backend.slice(0, backend.indexOf("name: named")).includes("global_fetch_strictly_public")).toBe(true);
    });
});
