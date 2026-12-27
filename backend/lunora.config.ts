/**
 * Lunora project config — read STATICALLY by codegen (`ts-morph`, never run),
 * so every value below must stay an inline string literal.
 *
 * `services` are the sibling Workers this backend calls over a Cloudflare
 * service binding (`ctx.services.<key>`, actions only). Lunora writes one
 * `services[]` entry per key into `wrangler.jsonc` (binding `SERVICE_<KEY>`),
 * records it in `package.json#lunora.services`, and `lunora dev` runs each one
 * in the backend's own `wrangler dev` session. The deploy is Alchemy's:
 * `alchemy.run.ts` binds the same `SERVICE_<KEY>` names.
 *
 * `services/embeddings` is deliberately absent: nothing in the backend calls it.
 */
export default {
    // Reviewed ERRORs. The team add writes an existing org member; the subject field comes from args by design:
    advisor: {
        accept: [
            {
                exportName: "addTeamMember",
                file: "auth/team",
                reason: "Adds another user by design. Requires canManageTeamMembers for the team, the team must belong to the caller's organization, and the target must already be a member of it.",
                rule: "owner_field_from_args_not_auth",
            },
        ],
    },
    // Procedures load lazily (one module each, on first call), which cuts Worker startup CPU.
    // Read by every entry point: codegen, `lunora dev`, `lunora build` and `prepare`.
    codegen: {
        lazyFunctions: true,
    },
    services: {
        browserRenderer: { dir: "../services/browser-renderer" },
        // The container-backed front of the document parser (`services/document-jobs`). Deployed only where `DOCUMENT_JOBS_ENABLED` is set
        // (`alchemy.run.ts`); unbound, the backend reads documents through `documentParser` alone.
        documentJobs: { dir: "../services/document-jobs" },
        documentParser: { dir: "../services/document-parser" },
        // The gateway is also PUBLIC (the browser posts to `/v1/*`), so a binding
        // to its default `fetch` would be indistinguishable from an internet
        // request: the backend must bind its `InternalApi` named entrypoint, which
        // only a service binding reaches. `rpc: false` because the entrypoint only
        // serves `fetch`: without it `ctx.services.llmGateway` is typed from the
        // gateway's own sources, which then join the type check of every project
        // compiling `_generated/` (apps/web, the browser extension) under THEIR
        // compiler options.
        llmGateway: { dir: "../services/llm-gateway", entrypoint: "InternalApi", rpc: false },
        nsfwChecker: { dir: "../services/nsfw-checker" },
        // The relay serves the internet on its own domain, so the backend must bind its `RelayControl` named entrypoint, for the same reasons.
        // Deployed only where a preview domain is set up (`alchemy.run.ts`); unbound, the feature is off.
        previewRelay: { dir: "../services/preview-relay", entrypoint: "RelayControl", rpc: false },
    },
    // Codegen emits a companion Worker (`lunora/_generated/companion/`) that serves the
    // advisor procedure list, so a hosted Studio can show the Advisors health score
    // without the list in this Worker's bundle. Alchemy deploys it as `AdvisorCompanion`
    // and binds it as `ADVISOR_COMPANION`; `lunora dev` runs it next to the backend.
    studio: { companion: true },
};
