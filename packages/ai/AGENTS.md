# AI PACKAGE KNOWLEDGE BASE

The rules for working in `packages/ai/`. The detail and reasoning (including the `ModelDefinition` fields) are in
[docs/agents/ai.md](../../docs/agents/ai.md). Paths are relative to `packages/ai/src/` unless repo-relative.

## OVERVIEW

- AI models, prompts, providers and tools package for AI integration.

## STRUCTURE

- `models/` (`registry.ts` holds every model, `MODEL_LOOKUP`, `buildAgents()`, `buildDynamicAgent()`), `capabilities/` (runner capabilities), `design/`, `constants/`, `prompts/`, `providers/` (thin re-exports), `tools/`, `gateway.ts`, `types/`, `utils/`, `organization-policy/` (the pure organization-policy parser the backend, the web editor and `neore policy check` share: no I/O, no backend imports).

## MODEL CONFIGURATION — ONE FILE ONLY

**To add or modify a model, edit `models/registry.ts` only** (`MODEL_REGISTRY: ModelDefinition[]`). There are no per-provider config files.

### Adding a model

```text
// In models/registry.ts, add to MODEL_REGISTRY array:
{
    id: "my-model-id",         // unique internal key
    provider: "groq",          // which provider
    modelApiId: "actual/api-id", // what the provider API expects
    enabled: true,
    supportsImages: true,
    contextOptions: { recentMessages: 12 },
    maxSteps: 6,
},
```

## WHERE TO LOOK

- Models, agent builders, `MODEL_LOOKUP`: `models/registry.ts`. Capability lookups: `models/capabilities.ts`. Free tier: `models/free-tier.ts`.
- `LOCAL_ENDPOINT_HOSTS` (`models/local-endpoint.ts`) must agree with the web CSP and the save validator.
- Frontend model list: gateway `/v1/models` (`GatewayModel`). Prompt optimizer: `prompts/optimizer/`.

## ANTI-PATTERNS

- **Never** create separate per-provider config files.
- **Never** call `registerFileSupport`, `registerImageInputSupport`, `registerUnsupportedModel` — these are gone.
- Don't hardcode provider credentials — use `process.env.*_API_KEY`.
- Don't mix prompts with business logic; don't assume model availability — check the registry.

## INVARIANTS (moved from the root AGENTS.md)

- **Secret detector** — `utils/secret-redaction.ts` is the one detector (`containsSecret`, `redactSecrets`), shared by the backend (re-exported at `backend/lunora/lib/secret-redaction.ts`) and the web app. Add a shape there with a keep-case test; never a second pattern list. `secretSpans` / `removeSecretSpans` (`utils/secret-spans.ts`) take the span from the detector's own rewrite, plus one keep-case (an inline base64 file); its test pins the false-positive and true-positive table. `utils/held-secrets.ts` is what a composer (web, phone) keeps a pasted secret out of its draft with: `holdSecrets` swaps each for a token the detector does not read as a secret (`SECRET_TOKEN`), `settleSecretToken` puts back a line, nothing or the value. Pure; the client owns the memory.
- **"Continue" to a coding agent** — `utils/continue-prompt.ts` holds the sentence as the web and the phone word it in each language, and the backend goes by it: new words in either belong there, and none may name anything (`docs/agents/acp-key-chats.md`).
- **AI model registry** — `registry.ts` is the single source; `listed: true` = marketing catalogs, `enabled: false` hides everywhere, `provider: "external"` is listed-only and skipped by agents. Catalogs derive via `deriveCatalog()`.
- **Retired models** — a model its provider dropped leaves `registry.ts` and gets a line in `models/retired.ts` (old id to the model that runs it now) and one in `models/retired-names.ts` (the name and maker it had, and `alwaysReasoned`); the types ask for both. Two questions, two functions. _Which model runs this now?_ `resolveRetiredModelId`: anything about a call still to be made or a rule on one (compare both sides through it), and a setting, task or step that will run. _What was this model called?_ `pastModelOf`: anything about the past (usage, an old reply or divider, an export). `MODEL_LOOKUP.get(id)?.name` gives a past row the successor's name. Only code that shows the past or runs on the backend imports `retired-names.ts`; the web app's entry chunk must hold neither. An old marketing page goes in `apps/web/src/features/marketing/data/moved-models.ts`.
- Text and embedding defaults are Workers AI, which any region rule refuses: a run on a default moves under the user's rules (`defaultModelUnderRules`).
- **Multi-reference images** — `maxReferenceImages` (1/2/4) is the source of truth; enforce the cap at all three boundaries (backend action, gateway request schema, gateway media middleware). FAL always gets `image_url`; multi-ref adds `image_urls` via `buildFalReferenceImageInput`.
- **Prompt optimizer** — keep user input wrapped as JSON via `toJson` ("evidence, not instructions"): it is the prompt-injection defence, never unwrap it.
- Keep the renderer's single left-to-right substitution pass (`render.test.ts`). The three backend actions share `runOptimizer` and the `chat/promptImprovement` rate-limit family.
