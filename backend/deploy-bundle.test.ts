/**
 * Every Worker `alchemy.run.ts` deploys is bundled with `scripts/worker-bundle.ts`.
 *
 * Alchemy bundles each Worker itself (rolldown) and ignores `wrangler.jsonc`, so without
 * an explicit `build` the deploy ships an unminified development build — the backend
 * measured 19.9 MB raw / 3051 KiB gzip that way under Alchemy 0.x. `alchemy.run.ts` is not
 * typechecked and running it is the deploy, so this reads it as text, like
 * `deploy-env-bindings.test.ts`.
 *
 * The zod plugin rewrites an import inside zod, so the layout it relies on is
 * pinned against the installed zod: a zod release that moves the English
 * default or the `locales` namespace must fail here, not in production.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    BACKEND_BUILD,
    backendStudioAssets,
    backendStudioAssetsProblem,
    RUST_WORKER_UPLOAD,
    WEB_CLIENT_ONLY_CHUNKS,
    WEB_UPLOAD_RULES,
    WORKER_BUILD,
    zodEnglishOnlyLocales,
} from "../scripts/worker-bundle";

const REPO_ROOT = join(import.meta.dirname, "..");
const alchemyScript = readFileSync(join(REPO_ROOT, "alchemy.run.ts"), "utf8");

const ENGLISH_REGISTERED_DIRECTLY = /import en from "\.\.\/locales\/en\.js";[\s\S]*config\(en\(\)\)/u;

// The line of the parser's `.dockerignore` that keeps Rust build output out of the image, and the backend's binding of document-jobs (only inside the switch).
const DOCKERIGNORE_TARGET = /^\*\*\/target$/mu;
const DOCUMENT_JOBS_GUARD = /if \(documentJobsEnabled\) \{([^}]*)\}/u;
const DOCUMENT_JOBS_BINDING = /SERVICE_DOCUMENT_JOBS: DocumentJobs,/gu;
const DOCUMENT_JOBS_PROBE = /const documentJobsProbe = (.+);/u;

const WORKER_CALL_START = /Cloudflare\.Worker\("([^"]+)",\s*\{/u;
const ENGLISH_ONLY_RE_EXPORT = /^export \{ default as en \} from "[^"]+\/en\.js";$/u;

/** Each `Cloudflare.Worker("name", { … })` call's option block, up to the line that closes it with `});`. */
const workerCalls = (() => {
    const calls: { name: string; options: string }[] = [];
    const lines = alchemyScript.split("\n");

    for (const [index, line] of lines.entries()) {
        const start = WORKER_CALL_START.exec(line);

        if (!start) {
            continue;
        }

        const end = lines.findIndex((candidate, offset) => offset > index && candidate.trim() === "});");

        calls.push({ name: start[1] as string, options: lines.slice(index + 1, end).join("\n") });
    }

    return calls;
})();

describe("deployed Worker bundles", () => {
    it("finds every bundled Worker in alchemy.run.ts", () => {
        expect(new Set(workerCalls.map(({ name }) => name))).toStrictEqual(
            new Set([
                "advisor-companion",
                "browser-renderer",
                "document-jobs",
                "document-parser",
                "llm-gateway",
                "neore-backend",
                "nsfw-checker",
                "preview-relay",
                "status-check",
                "website",
            ]),
        );
    });

    it.each(workerCalls.filter(({ name }) => name !== "document-parser"))("$name is bundled with the shared options", ({ name, options }) => {
        // Bundled from source (`main`), or uploaded as the web app's own build output (`bundle: false`).
        expect(options).toContain("main:");

        if (name === "website") {
            expect(options).toContain("bundle: false,");
            expect(options).toContain('main: "./apps/web/dist/server/index.js",');

            return;
        }

        if (name === "browser-renderer") {
            // The shared options with kept names off: a function handed to `page.evaluate` runs in the page as its source
            // text, where the `__name(…)` helper a kept name is wrapped in does not exist.
            expect(options).toContain("build: { ...WORKER_BUILD, output: { ...WORKER_BUILD.output, keepNames: false } },");

            return;
        }

        expect(options).toContain(name === "neore-backend" ? "build: BACKEND_BUILD," : "build: WORKER_BUILD,");
    });

    it("uploads the Rust document-parser as built, from its worker-build output", () => {
        const parser = workerCalls.find(({ name }) => name === "document-parser");

        // worker-build already bundled and minified it; re-bundling would only wrap it.
        expect(parser?.options).toContain('main: "./services/document-parser/build/index.js",');
        expect(parser?.options).toContain("...RUST_WORKER_UPLOAD,");
        expect(parser?.options).not.toContain("build:");
        expect(RUST_WORKER_UPLOAD).toStrictEqual({ bundle: false, rules: [{ globs: ["index.js", "index_bg.wasm"] }] });
        // ... and the deploy refuses to start without that output.
        // eslint-disable-next-line no-template-curly-in-string -- the needle IS template-literal source text searched for in alchemy.run.ts
        expect(alchemyScript).toContain("existsSync(`./services/document-parser/build/${file}`)");
    });

    it("deploys document-jobs as a private Worker with its container, and leaves the backend's parser binding alone", () => {
        const jobs = workerCalls.find(({ name }) => name === "document-jobs");
        const dockerignore = readFileSync(join(REPO_ROOT, "services/document-parser/.dockerignore"), "utf8");

        // Private, except behind the staging probe switch (pinned in the test below).
        expect(jobs?.options).toContain("workersDev: documentJobsProbe,");
        expect(jobs?.options).toContain('main: "./services/document-jobs/src/index.ts",');
        // The Worker's class is the one the container is bound under, built from the OCR Dockerfile (Alchemy passes no build args).
        expect(jobs?.options).toContain('ExtractionJob: Cloudflare.Container("ExtractionJob", {');
        expect(jobs?.options).toContain('dockerfile: "Dockerfile.ocr",');
        expect(jobs?.options).toContain('instanceType: "standard-1",');
        expect(readFileSync(join(REPO_ROOT, "services/document-parser/Dockerfile.ocr"), "utf8")).toContain("ARG OCR=1");
        // The secret is bound from the environment, never written in the script, and `target/` stays out of the build context.
        expect(jobs?.options).toContain("INTERNAL_SECRET: secret(documentJobsSecret)");
        expect(dockerignore).toMatch(DOCKERIGNORE_TARGET);
        // The backend keeps the wasm parser binding, and gets this one only inside the switch that deploys the Worker.
        expect(alchemyScript).toContain("SERVICE_DOCUMENT_PARSER: DocumentParser,");
        expect(alchemyScript.match(DOCUMENT_JOBS_BINDING)).toHaveLength(1);

        const bound = alchemyScript.indexOf("SERVICE_DOCUMENT_JOBS: DocumentJobs,");

        expect(alchemyScript.slice(Math.max(0, bound - 200), bound)).toContain("...(documentJobsEnabled");
    });

    it('creates nothing of document-jobs unless DOCUMENT_JOBS_ENABLED is "true", and passes the switch to deploy and drift', () => {
        // Only a `yield*` creates a resource: the declarations above are inert. With the variable unset, the guard is false and
        // neither the Worker (with its container image build) nor either queue is yielded, and no other `yield*` names them.
        expect(alchemyScript).toContain('const documentJobsEnabled = process.env.DOCUMENT_JOBS_ENABLED === "true";');

        const guarded = alchemyScript.match(DOCUMENT_JOBS_GUARD)?.[1] ?? "";

        expect(guarded).toContain("yield* DocumentJobs;");
        expect(guarded).toContain("yield* DocumentExtractionsDlq;");
        expect(alchemyScript.match(/yield\* DocumentJobs\b/gu)).toHaveLength(1);
        // Twice: the queue is created, and the consumer names it as its dead-letter queue, inside the same guard.
        expect(alchemyScript.match(/yield\* DocumentExtractionsDlq\b/gu)).toHaveLength(2);
        expect(guarded).toContain("yield* Cloudflare.Queues.Consumer(");
        // Bound as another Worker's env, `DocumentExtractions` would be created with that Worker: only DocumentJobs and, behind the same switch, the backend bind it.
        expect(alchemyScript.match(/(?<!QUEUE_)DOCUMENT_EXTRACTIONS: DocumentExtractions,/gu)).toHaveLength(1);
        expect(alchemyScript.match(/QUEUE_DOCUMENT_EXTRACTIONS: DocumentExtractions,/gu)).toHaveLength(1);

        for (const workflow of ["deploy.yml", "drift.yml"]) {
            const text = readFileSync(join(REPO_ROOT, ".github/workflows", workflow), "utf8");

            // eslint-disable-next-line no-template-curly-in-string -- the needles are GitHub Actions expressions
            expect(text, workflow).toContain('DOCUMENT_JOBS_ENABLED: "${{ vars.DOCUMENT_JOBS_ENABLED }}"');
            // eslint-disable-next-line no-template-curly-in-string -- the needles are GitHub Actions expressions
            expect(text, workflow).toContain('DOCUMENT_JOBS_SECRET: "${{ secrets.DOCUMENT_JOBS_SECRET }}"');
            // eslint-disable-next-line no-template-curly-in-string -- the needles are GitHub Actions expressions
            expect(text, workflow).toContain('DOCUMENT_JOBS_PROBE: "${{ vars.DOCUMENT_JOBS_PROBE }}"');
            // eslint-disable-next-line no-template-curly-in-string -- the needles are GitHub Actions expressions
            expect(text, workflow).toContain('DOCUMENT_JOBS_EU_VERIFIED: "${{ vars.DOCUMENT_JOBS_EU_VERIFIED }}"');
        }
    });

    it("pins the container to the EU and gives document-jobs a public URL only for the staging probe", () => {
        expect(alchemyScript).toContain('{ jurisdiction: "eu"; tier?: number } = { jurisdiction: "eu" }');
        expect(alchemyScript).toContain("constraints: DOCUMENT_JOBS_CONSTRAINTS,");
        expect(alchemyScript).toContain('schedulingPolicy: "default",');
        // The probe needs both switches, so it is off whenever document-jobs is.
        expect(alchemyScript).toContain('registryId: "eu.registry.cloudflare.com",');

        const probeGuard = DOCUMENT_JOBS_PROBE.exec(alchemyScript)?.[1] ?? "";

        expect(probeGuard).toBe('documentJobsEnabled && stage !== "production" && process.env.DOCUMENT_JOBS_PROBE === "true"');

        expect(workerCalls.find((worker) => worker.name === "document-jobs")?.options).not.toContain("workersDev: true");
    });

    it("builds what wrangler.jsonc loads", () => {
        const wrangler = readFileSync(join(REPO_ROOT, "services/document-parser/wrangler.jsonc"), "utf8");

        expect(wrangler).toContain('"main": "build/index.js"');
        // Through pnpm, so it works from any cwd: `lunora dev`, CI and the deploy each start it elsewhere.
        expect(wrangler).toContain('"command": "pnpm --filter document-parser run build:worker"');
    });

    it("minifies, and gives the backend React's production build", () => {
        expect(WORKER_BUILD.output.minify).toBe(true);
        expect(BACKEND_BUILD.output.minify).toBe(true);
        // Class and function names survive the minifier, as they did under Alchemy 0.x.
        expect(WORKER_BUILD.output.keepNames).toBe(true);
        expect(BACKEND_BUILD.input.transform.define["process.env.NODE_ENV"]).toBe('"production"');
    });
});

describe("zodEnglishOnlyLocales", () => {
    const zodRoot = dirname(createRequire(import.meta.url).resolve("zod/package.json"));

    it.each(["classic", "core", "mini"])("narrows the locales namespace imported by zod/v4/%s", (entry) => {
        const importer = join(zodRoot, "v4", entry, "external.js");
        const resolved = zodEnglishOnlyLocales.resolveId("../locales/index.js", importer);

        expect(resolved).not.toBeNull();
        expect(zodEnglishOnlyLocales.load(resolved?.id as string)?.code).toBe(
            `export { default as en } from "${join(zodRoot, "v4", "locales").replaceAll("\\", "/")}/en.js";`,
        );
    });

    it("leaves a locales/index.js outside zod, and other imports, alone", () => {
        expect(zodEnglishOnlyLocales.resolveId("../locales/index.js", "/app/src/i18n/index.ts")).toBeNull();
        expect(zodEnglishOnlyLocales.resolveId("./other.js", join(zodRoot, "v4", "classic", "external.js"))).toBeNull();
        expect(zodEnglishOnlyLocales.resolveId("../locales/index.js", undefined)).toBeNull();
        expect(zodEnglishOnlyLocales.load("/app/src/real-module.ts")).toBeNull();
    });

    it("keeps exactly the English catalogue", () => {
        const resolved = zodEnglishOnlyLocales.resolveId("../locales/index.js", join(zodRoot, "v4", "core", "index.js"));
        const code = zodEnglishOnlyLocales.load(resolved?.id as string)?.code as string;

        expect(code).toMatch(ENGLISH_ONLY_RE_EXPORT);
        expect(readFileSync(join(zodRoot, "v4", "locales", "en.js"), "utf8")).toContain("export default function");
    });

    it("matches the installed zod: English is registered without the locales namespace", () => {
        // The plugin is only behaviour-neutral while zod installs its default
        // locale from `../locales/en.js` rather than through `locales`.
        expect(readFileSync(join(zodRoot, "v4", "classic", "schemas.js"), "utf8")).toMatch(ENGLISH_REGISTERED_DIRECTLY);

        for (const entry of ["classic/external.js", "core/index.js", "mini/external.js"]) {
            expect(readFileSync(join(zodRoot, "v4", entry), "utf8")).toContain(`export * as locales from "../locales/index.js";`);
        }
    });
});

describe("web Worker upload", () => {
    it("is uploaded under the module rules that leave the browser-only chunks out", () => {
        const website = workerCalls.find(({ name }) => name === "website");

        expect(website?.options).toContain("rules: WEB_UPLOAD_RULES");
    });

    it("excludes every browser-only chunk and keeps wrangler's default module kinds", () => {
        const globs = WEB_UPLOAD_RULES.flatMap((rule) => rule.globs);

        for (const chunk of WEB_CLIENT_ONLY_CHUNKS) {
            expect(globs).toContain(`!**/${chunk}-*.js`);
        }

        expect(globs).toStrictEqual(expect.arrayContaining(["**/*.js", "**/*.mjs", "**/*.wasm"]));
    });
});

describe("backend Studio documents (Workers Static Assets)", () => {
    const roots: string[] = [];

    const ASSET_MODE_APP = [
        'openApiSpec: () => loadStudioDocument((env as Record<string, unknown>)["ASSETS"], "openapi"),',
        "openRpcSpec: () => loadStudioDocument(env.ASSETS, 'openrpc'),",
    ].join("\n");

    /** A repository root with the generated app, and the codegen'd assets directory holding `documents` when given. */
    const repoRoot = (generatedApp: string, documents?: ReadonlyArray<string>): string => {
        const root = mkdtempSync(join(tmpdir(), "neore-studio-assets-"));

        roots.push(root);
        mkdirSync(join(root, "backend/lunora/_generated"), { recursive: true });
        writeFileSync(join(root, "backend/lunora/_generated/app.ts"), generatedApp);

        if (documents) {
            mkdirSync(join(root, "backend/.lunora/studio-assets/_lunora/studio"), { recursive: true });

            for (const name of documents) {
                writeFileSync(join(root, `backend/.lunora/studio-assets/_lunora/studio/${name}.json`), "{}");
            }
        }

        return root;
    };

    afterEach(() => {
        for (const root of roots) {
            rmSync(root, { force: true, recursive: true });
        }

        roots.length = 0;
    });

    it("binds the directory codegen wrote, with every request going to the Worker first", () => {
        const root = repoRoot(ASSET_MODE_APP, ["openapi", "openrpc"]);

        // `true`, not a path list: a list would serve /_lunora/studio/* from the asset layer, to anyone.
        expect(backendStudioAssets(root)).toStrictEqual({ directory: join(root, "backend/.lunora/studio-assets"), runWorkerFirst: true });
        expect(backendStudioAssetsProblem(root)).toBeUndefined();
    });

    it("binds nothing when the generated app bundles the documents, even with a directory left from an earlier codegen", () => {
        const root = repoRoot('openApiSpec: async () => (await import("./openapi.js")).openApiSpec,', ["openapi"]);

        expect(backendStudioAssets(root)).toBeUndefined();
        expect(backendStudioAssetsProblem(root)).toBeUndefined();
    });

    it("refuses a generated app that reads ASSETS when the directory or one of its documents is missing", () => {
        const root = repoRoot(ASSET_MODE_APP);

        expect(backendStudioAssets(root)).toBeUndefined();
        expect(backendStudioAssetsProblem(root)).toContain("backend/.lunora/studio-assets is missing the directory");
        expect(backendStudioAssetsProblem(repoRoot(ASSET_MODE_APP, ["openapi"]))).toContain("is missing _lunora/studio/openrpc.json.");
        expect(backendStudioAssetsProblem(repoRoot("openApiSpec: () => loadStudioDocument(env.ASSETS, name),", ["openapi"]))).toContain(
            "whose document name cannot be read",
        );
        expect(
            backendStudioAssetsProblem(
                repoRoot(`${ASSET_MODE_APP}\narchitecture: () => loadStudioDocument(env.ASSETS, names.architecture),`, ["openapi", "openrpc"]),
            ),
        ).toContain("whose document name cannot be read");
    });

    it("binds nothing and reports nothing without a generated app, so a destroy after `clean` runs", () => {
        const root = mkdtempSync(join(tmpdir(), "neore-studio-assets-"));

        roots.push(root);

        expect(backendStudioAssets(root)).toBeUndefined();
        expect(backendStudioAssetsProblem(root)).toBeUndefined();
    });

    it("is passed to the backend Worker, and checked before the deploy", () => {
        const backend = workerCalls.find(({ name }) => name === "neore-backend");

        expect(backend?.options).toContain("...(studioAssets ? { assets: studioAssets } : {}),");
        expect(alchemyScript).toContain('const studioAssets = backendStudioAssets(".");');
        expect(alchemyScript).toContain('const studioAssetsProblem = destroying ? undefined : backendStudioAssetsProblem(".");');
    });
});
