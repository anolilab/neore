import type { RetiredModelId } from "./retired";
import { isRetiredModelId } from "./retired";

/** What a model a provider no longer serves was. What runs it now is in `retired.ts`. */
export interface RetiredModel {
    /**
     * It reasoned on every reply, and its successor takes an effort: a chat saved on it that has none of its own asks for medium, so it
     * keeps thinking. Not set where the successor cannot reason (Command A), or always does and takes no effort (DeepSeek R1 0528).
     */
    alwaysReasoned?: true;
    /** The name it had. */
    name: string;
    /** The display name of its maker. */
    provider: string;
}

/** Every id of `RETIRED_MODEL_ALIASES`, with the name and maker the model had. */
export const RETIRED_MODELS: Readonly<Record<RetiredModelId, RetiredModel>> = {
    "anthropic/claude-opus-4": { name: "Claude Opus 4", provider: "Anthropic" },
    "anthropic/claude-opus-4.5:thinking": { alwaysReasoned: true, name: "Claude Opus 4.5 Thinking", provider: "Anthropic" },
    "anthropic/claude-opus-4.6:thinking": { alwaysReasoned: true, name: "Claude Opus 4.6 Thinking", provider: "Anthropic" },
    "anthropic/claude-sonnet-4": { name: "Claude Sonnet 4", provider: "Anthropic" },
    "anthropic/claude-sonnet-4.5:thinking": { alwaysReasoned: true, name: "Claude Sonnet 4.5 Thinking", provider: "Anthropic" },
    "anthropic/claude-sonnet-4.6:thinking": { alwaysReasoned: true, name: "Claude Sonnet 4.6 Thinking", provider: "Anthropic" },
    "arcee-ai/trinity-large-preview": { name: "Trinity Large", provider: "Arcee" },
    "arcee-ai/trinity-mini": { name: "Trinity Mini", provider: "Arcee" },
    "bytedance-seed/seed-1.6": { name: "Seed 1.6", provider: "ByteDance" },
    "bytedance-seed/seed-1.6-flash": { name: "Seed 1.6 Flash", provider: "ByteDance" },
    "bytedance-seed/seed-1.8": { name: "Seed 1.8", provider: "ByteDance" },
    "cf-gemma-3-12b": { name: "Gemma 3 12B (Workers AI)", provider: "Google" },
    "cf-kimi-k2.5": { name: "Kimi K2.5 (Workers AI)", provider: "Moonshot" },
    "cf-nemotron-3-120b": { name: "Nemotron 3 120B (Workers AI)", provider: "NVIDIA" },
    "cf-qwen3-30b-a3b": { name: "Qwen3 30B A3B (Workers AI)", provider: "Qwen" },
    "claude-opus-4": { name: "Claude Opus 4", provider: "Anthropic" },
    "claude-sonnet-4": { name: "Claude Sonnet 4", provider: "Anthropic" },
    "cohere/command-a:thinking": { name: "Command A Thinking", provider: "Cohere" },
    "deepseek/deepseek-r1": { name: "DeepSeek R1", provider: "DeepSeek" },
    "deepseek/deepseek-r1-distill-qwen-32b": { name: "DeepSeek R1 Distill", provider: "DeepSeek" },
    "deepseek/deepseek-v3.2-exp:thinking": { alwaysReasoned: true, name: "DeepSeek V3.2 Exp Thinking", provider: "DeepSeek" },
    "deepseek/deepseek-v3.2:thinking": { alwaysReasoned: true, name: "DeepSeek V3.2 Thinking", provider: "DeepSeek" },
    "gemma3-8b:free": { name: "Gemma 3 8B (free)", provider: "Google" },
    "google/gemini-2.0-flash-001": { name: "Gemini 2.0 Flash", provider: "Google" },
    "google/gemini-2.0-flash-lite-001": { name: "Gemini 2.0 Flash Lite", provider: "Google" },
    "google/gemini-2.5-flash": { name: "Gemini 2.5 Flash", provider: "Google" },
    "google/gemini-2.5-flash:thinking": { alwaysReasoned: true, name: "Gemini 2.5 Flash Thinking", provider: "Google" },
    "google/gemini-2.5-pro": { name: "Gemini 2.5 Pro", provider: "Google" },
    "google/gemini-2.5-pro:thinking": { alwaysReasoned: true, name: "Gemini 2.5 Pro Thinking", provider: "Google" },
    "google/gemini-3-flash-preview:thinking": { alwaysReasoned: true, name: "Gemini 3 Flash Thinking", provider: "Google" },
    "google/gemini-3-pro-preview": { name: "Gemini 3 Pro", provider: "Google" },
    "gpt-oss-20b:free": { name: "GPT-OSS 20B (free)", provider: "OpenAI" },
    "inception/mercury": { name: "Mercury 2", provider: "Inception" },
    "kwaipilot/kat-coder-pro-v1": { name: "KAT-Coder-Pro V1", provider: "Kwaipilot" },
    "minimax/minimax-m1-80k": { name: "MiniMax M1 80K", provider: "MiniMax" },
    "minimax/minimax-m2": { name: "MiniMax M2", provider: "MiniMax" },
    "minimax/minimax-m2.1": { name: "MiniMax M2.1", provider: "MiniMax" },
    "minimax/minimax-m2.1-lightning": { name: "MiniMax M2.1 Lightning", provider: "MiniMax" },
    "mistralai/devstral-2512": { name: "Devstral 2", provider: "Mistral" },
    "mistralai/devstral-small-2512": { name: "Devstral Small 2", provider: "Mistral" },
    "mistralai/magistral-medium-2506": { name: "Magistral Medium", provider: "Mistral" },
    "mistralai/magistral-small-2506": { name: "Magistral Small", provider: "Mistral" },
    "mistralai/ministral-3b-2501": { name: "Ministral 3 3B", provider: "Mistral" },
    "mistralai/ministral-8b-2501": { name: "Ministral 3 8B", provider: "Mistral" },
    "mistralai/mistral-medium-latest": { name: "Mistral Medium", provider: "Mistral" },
    "moonshotai/kimi-k2": { name: "Kimi K2", provider: "Moonshot" },
    "moonshotai/kimi-k2-0905": { name: "Kimi K2 0905", provider: "Moonshot" },
    "moonshotai/kimi-k2-thinking": { name: "Kimi K2 Thinking", provider: "Moonshot" },
    "moonshotai/kimi-k2.5:thinking": { alwaysReasoned: true, name: "Kimi K2.5 Thinking", provider: "Moonshot" },
    o3: { alwaysReasoned: true, name: "o3", provider: "OpenAI" },
    "openai/gpt-5-codex": { name: "GPT-5 Codex", provider: "OpenAI" },
    "openai/gpt-5-medium": { alwaysReasoned: true, name: "GPT-5 Medium", provider: "OpenAI" },
    "openai/gpt-5.1:thinking": { alwaysReasoned: true, name: "GPT-5.1 Thinking", provider: "OpenAI" },
    "openai/gpt-5.2:thinking": { alwaysReasoned: true, name: "GPT-5.2 Thinking", provider: "OpenAI" },
    "openai/o3": { alwaysReasoned: true, name: "o3", provider: "OpenAI" },
    "openai/o4-mini": { alwaysReasoned: true, name: "o4 Mini", provider: "OpenAI" },
    "qwen3-8b:free": { name: "Qwen3 8B (free)", provider: "Qwen" },
    "qwen/qwen3-4b": { name: "Qwen3 4B", provider: "Alibaba" },
    "qwen/qwen3-4b:thinking": { alwaysReasoned: true, name: "Qwen3 4B Thinking", provider: "Alibaba" },
    "qwen/qwen3-32b:thinking": { alwaysReasoned: true, name: "Qwen3 32B Thinking", provider: "Alibaba" },
    "qwen/qwen3-235b-a22b": { name: "Qwen3 235B", provider: "Alibaba" },
    "qwen/qwen3-235b-a22b-thinking-2507": { alwaysReasoned: true, name: "Qwen3 235B Thinking", provider: "Alibaba" },
    "qwen/qwen3-coder-plus": { name: "Qwen3 Coder Plus", provider: "Alibaba" },
    "qwen/qwen3-max": { name: "Qwen3 Max", provider: "Alibaba" },
    "qwen/qwen3-max-preview": { name: "Qwen3 Max Preview", provider: "Alibaba" },
    "qwen/qwen3-max:thinking": { alwaysReasoned: true, name: "Qwen3 Max Thinking", provider: "Alibaba" },
    "qwen/qwen3-next-80b-a3b:thinking": { name: "Qwen3 Next 80B Thinking", provider: "Alibaba" },
    "qwen/qwen3-vl-30b-instruct": { name: "Qwen3 VL 30B", provider: "Alibaba" },
    "qwen/qwen3-vl-30b-instruct:thinking": { alwaysReasoned: true, name: "Qwen3 VL 30B Thinking", provider: "Alibaba" },
    "qwen/qwen3-vl-72b-instruct": { name: "Qwen3 VL", provider: "Alibaba" },
    "qwen/qwen3-vl-72b-instruct:thinking": { alwaysReasoned: true, name: "Qwen3 VL Thinking", provider: "Alibaba" },
    "qwen/qwen3.5-flash": { name: "Qwen3.5 Flash", provider: "Alibaba" },
    "qwen/qwen3.5-plus": { name: "Qwen3.5 Plus", provider: "Alibaba" },
    "stepfun/step-3.5-flash": { name: "Step 3.5 Flash", provider: "StepFun" },
    "x-ai/grok-4-fast": { name: "Grok 4 Fast", provider: "xAI" },
    "x-ai/grok-4-fast:thinking": { alwaysReasoned: true, name: "Grok 4 Fast Thinking", provider: "xAI" },
    "x-ai/grok-4.1-fast:thinking": { alwaysReasoned: true, name: "Grok 4.1 Fast Thinking", provider: "xAI" },
    "x-ai/grok-code-fast-1": { name: "Grok Code", provider: "xAI" },
    "z-ai/glm-4.5": { name: "GLM 4.5", provider: "Z.AI" },
    "z-ai/glm-4.5v": { name: "GLM 4.5v", provider: "Z.AI" },
    "z-ai/glm-4.6v-flash": { name: "GLM 4.6V Flash", provider: "Z.AI" },
    "z-ai/glm-5:thinking": { alwaysReasoned: true, name: "GLM 5 Thinking", provider: "Z.AI" },
};

/**
 * What the model `id` was called, and by whom it was made. For anything about the past (usage, an old reply, a note, an export): a
 * retired model keeps the name it had, since its successor did not do that work. `current` finds a model that is still served.
 */
export const pastModelOf = (
    id: string,
    current: (id: string) => { displayProvider?: string; name?: string } | undefined,
): { maker?: string; name?: string } => {
    if (isRetiredModelId(id)) {
        const { name, provider } = RETIRED_MODELS[id];

        return { maker: provider, name };
    }

    const row = current(id);

    return { maker: row?.displayProvider, name: row?.name };
};

/** The midpoint of the effort slider (0 to 100, `EFFORT_DEFAULT` in the web app), which reads as "medium". */
export const MEDIUM_EFFORT = 50;

/**
 * The effort a run on the model saved as `savedId` asks for: the one that is set, else medium for a retired model that always
 * reasoned ({@link RetiredModel.alwaysReasoned}), else none.
 */
export const effortForRun = (savedId: string, effort: number | undefined): number | undefined =>
    effort ?? (isRetiredModelId(savedId) && RETIRED_MODELS[savedId].alwaysReasoned ? MEDIUM_EFFORT : undefined);
