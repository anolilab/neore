import { MODEL_LOOKUP, resolveRetiredModelId } from "@neore/ai/models";

/**
 * Build the `providerOptions` bag for a reasoning-capable model.
 *
 * Three things were wrong with the two hand-rolled copies this replaces, and
 * together they meant a user's reasoning-effort choice never reached any
 * provider:
 *
 *  1. **The bag was flat** — `{ reasoningEffort }` — while the AI SDK and the
 *     gateway's `filterProviderOptions` both index it by provider name. That
 *     filter does `options[provider]`, so a flat bag resolved to `undefined`
 *     and the whole option was dropped before the request was built.
 *  2. **The keys were wrong per provider.** The gateway allowlists
 *     `reasoningEffort` for `openai`/`xai` and `reasoning` for `openrouter`;
 *     `anthropic` takes `thinking` and `google` takes `thinkingConfig`. The old
 *     code wrote `reasoningEffort` for anthropic and google, which the
 *     allowlist would have stripped even had the nesting been right.
 *  3. **The scales disagreed.** The composer's slider emits 0/25/50/75/100
 *     (five stops), while the mapping assumed 1–3: `effortMap[100]` missed and
 *     fell through to "medium", and google got `Math.min(effort, 3)` — so every
 *     value above 3 collapsed to the same request.
 *
 * The anthropic and google branches were effectively dead regardless: in
 * `MODEL_REGISTRY` reasoning models are served through `openrouter` (the large
 * majority), `xai` and `openai`, and the Anthropic and Google ones are reached
 * via* openrouter rather than as a primary provider. So this maps only the
 * providers that actually host reasoning models, and invents no token budgets
 * for the ones that would need them.
 */

/**
 * The effort a run sends: the stored one, else, for an id that named an always-thinking variant a provider has since
 * removed (`anthropic/claude-sonnet-4.6:thinking`, now an alias of its own model), the slider's midpoint, so a chat
 * saved on that variant keeps thinking. The same holds for the removed models of {@link ALWAYS_REASONED}. An id whose
 * successor cannot reason sends none, and so does any other id without a stored effort.
 */
export const effortForRun = (model: string, effort: number | undefined): number | undefined =>
    effort ??
    ((model.endsWith(":thinking") || ALWAYS_REASONED.has(model)) &&
    resolveRetiredModelId(model) !== model &&
    MODEL_LOOKUP.get(model)?.filterCapabilities?.includes("reasoning")
        ? MEDIUM_EFFORT
        : undefined);

/**
 * Removed models that reasoned on every reply without a `:thinking` in their id, and whose successor takes an effort.
 * `deepseek/deepseek-r1` and its distill are not here: DeepSeek R1 0528 always reasons and takes none.
 */
const ALWAYS_REASONED: ReadonlySet<string> = new Set(["o3", "openai/gpt-5-medium", "openai/o3", "openai/o4-mini", "qwen/qwen3-235b-a22b-thinking-2507"]);

/** The slider's midpoint (`EFFORT_DEFAULT` in the web app), which reads as "medium". */
const MEDIUM_EFFORT = 50;

/** Models in Auto's reasoning tier that reason only when a call asks for it. */
const REASONS_ON_REQUEST: ReadonlySet<string> = new Set(["openai/gpt-5.1"]);

/** The effort of an Auto reply with none of its own: medium where the reasoning tier picked a model that would not think unasked. */
export const effortForRoute = (model: string, tier: string): number | undefined =>
    tier === "reasoning" && REASONS_ON_REQUEST.has(model) ? MEDIUM_EFFORT : undefined;

/** The composer slider's five stops, collapsed onto the three levels every provider accepts. */
export type ReasoningLevel = "high" | "low" | "medium";

/**
 * Map the 0–100 slider onto a level.
 *
 * The slider's own labels are Low / Medium-Low / Medium / Medium-High / High,
 * so the two below the midpoint read as low and the two above as high.
 */
export const toReasoningLevel = (effort: number): ReasoningLevel => {
    if (effort < 40) {
        return "low";
    }

    if (effort < 70) {
        return "medium";
    }

    return "high";
};

/**
 * Returns a provider-keyed `providerOptions` bag, or `undefined` when there is
 * nothing to send — which is the signal to omit the parameter entirely rather
 * than pass an empty object.
 */
export const buildReasoningProviderOptions = (
    effort: number | undefined,
    provider: string,
    // `undefined` because both call sites derive this from an optional
    // `filterCapabilities?.includes(...)`; absent means unsupported.
    supportsReasoningEffort: boolean | undefined,
): Record<string, Record<string, unknown>> | undefined => {
    if (effort === undefined || !supportsReasoningEffort) {
        return undefined;
    }

    const level = toReasoningLevel(effort);

    switch (provider) {
        case "openai": {
            return { openai: { reasoningEffort: level } };
        }

        case "openrouter": {
            return { openrouter: { reasoning: { effort: level } } };
        }

        case "xai": {
            // xAI's `reasoning_effort` accepts only "low" and "high"; sending
            // "medium" is a 400, so the midpoint resolves upward.
            return { xai: { reasoningEffort: level === "low" ? "low" : "high" } };
        }

        default: {
            // Every other provider either has no reasoning-effort control or
            // needs a token budget we have no basis to invent. Sending an
            // unknown key risks a 400 that the health tracker would read as the
            // provider being unhealthy.
            return undefined;
        }
    }
};

/** Workers AI models that reason before they answer and take a `reasoning_effort` ("low" | "medium" | "high"). */
const WORKERS_AI_REASONING_MODELS: ReadonlySet<string> = new Set(["cf-gpt-oss-20b", "cf-gpt-oss-120b"]);

/**
 * `providerOptions` for a small structured utility call with an output cap (belief revision, labelling an import),
 * or `undefined` for a model that does not reason. The default utility model (`cf-gpt-oss-20b`) reasons before it
 * answers, the Workers AI adapter sends the cap as `max_tokens`, and nothing in the gateway reserves room for the
 * reasoning, so low effort keeps the cap for the answer. The adapter sends `reasoning_effort` to every Workers AI
 * model it is given, so it is set only for the models listed: the other utility fallbacks do not reason.
 */
export const lowReasoningUtilityOptions = (model: { modelId: string }): { "workers-ai": { reasoning_effort: "low" } } | undefined =>
    WORKERS_AI_REASONING_MODELS.has(model.modelId) ? { "workers-ai": { reasoning_effort: "low" } } : undefined;
