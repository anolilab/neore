// ---------------------------------------------------------------------------
// Unified model registry — single source of truth for ALL model data.
//
// Fields:
//   - id/provider/modelApiId: operational identity
//   - listed: true → appears on marketing pages (footer, /models, landing)
//   - slug/name/desc/displayProvider/tier: display data for marketing pages
//   - enabled: false → hidden from picker AND from marketing catalog
//   - provider: "external" → marketing-only, no API integration (skipped by agents)
// ---------------------------------------------------------------------------

// NOTE: No value imports from provider SDKs at module level.
// All provider SDK imports are deferred inside buildAgents() / buildDynamicAgent()
// via dynamic import() to prevent those heavy modules from being evaluated during
// the backend bundler's module-analysis phase (which has a 64 MB memory budget).

import type { LanguageModelV3 } from "@ai-sdk/provider";

import { resolveRetiredModelId, RETIRED_MODEL_ALIASES, RetiredAliasMap } from "./retired";
import type { AgentConfig, ModelDefinition } from "./types";

// Preset voices of FAL's MiniMax Speech 02 (`voice_setting.voice_id`), listed on
// fal.ai/models/fal-ai/minimax/speech-02-turbo/api (verified 2026-09-26).
const MINIMAX_SPEECH_VOICES = [
    "Wise_Woman",
    "Friendly_Person",
    "Inspirational_girl",
    "Deep_Voice_Man",
    "Calm_Woman",
    "Casual_Guy",
    "Lively_Girl",
    "Patient_Man",
    "Young_Knight",
    "Determined_Man",
    "Lovely_Girl",
    "Decent_Boy",
    "Imposing_Manner",
    "Elegant_Man",
    "Abbess",
    "Sweet_Girl_2",
    "Exuberant_Girl",
] as const;

// ── FAL provider factory (image / video / transcription / speech) ─────────────
// These helpers use dynamic import so they don't pull @ai-sdk/fal into the
// module-level dependency graph.

/** Create a FAL provider instance, optionally with a user-supplied API key (BYOK). */
export const createFalProvider = async (apiKey?: string) => {
    const { createFal } = await import("@ai-sdk/fal");

    return createFal({ apiKey: apiKey ?? process.env.FAL_API_KEY });
};

// ── OpenAI provider factory (image) ──────────────────────────────────────────
// Dynamic import to avoid loading @ai-sdk/openai at module-analysis time.
// NOTE: @ai-sdk/openai does NOT expose a .video() method — Sora models are
// registered but cannot produce an AgentConfig videoModel until SDK support
// lands. They are gated by a PostHog feature flag in the meantime.

/** Create an OpenAI provider instance, optionally with a user-supplied API key (BYOK). */
export const createOpenAIProvider = async (apiKey?: string) => {
    const { createOpenAI } = await import("@ai-sdk/openai");

    return createOpenAI({ apiKey: apiKey ?? process.env.OPENAI_API_KEY });
};

// ── xAI provider factory (image) ────────────────────────────────────────────
// Dynamic import to avoid loading @ai-sdk/xai at module-analysis time.

/** Create an xAI provider instance, optionally with a user-supplied API key (BYOK). */
export const createXaiProvider = async (apiKey?: string) => {
    const { createXai } = await import("@ai-sdk/xai");

    return createXai({ apiKey: apiKey ?? process.env.XAI_API_KEY });
};

// ── Google provider factory (image) ─────────────────────────────────────────
// Dynamic import to avoid loading @ai-sdk/google at module-analysis time.

/** Create a Google Generative AI provider instance, optionally with a user-supplied API key (BYOK). */
export const createGoogleProvider = async (apiKey?: string) => {
    const { createGoogleGenerativeAI } = await import("@ai-sdk/google");

    return createGoogleGenerativeAI({ apiKey: apiKey ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY });
};

// ── Luma provider factory (image) ───────────────────────────────────────────
// Dynamic import to avoid loading @ai-sdk/luma at module-analysis time.

/** Create a Luma provider instance, optionally with a user-supplied API key (BYOK). */
export const createLumaProvider = async (apiKey?: string) => {
    const { createLuma } = await import("@ai-sdk/luma");

    return createLuma({ apiKey: apiKey ?? process.env.LUMA_API_KEY });
};

// ── Replicate provider factory (image + video) ─────────────────────────────
// Dynamic import to avoid loading @ai-sdk/replicate at module-analysis time.

/** Create a Replicate provider instance, optionally with a user-supplied API token (BYOK). */
export const createReplicateProvider = async (apiToken?: string) => {
    const { createReplicate } = await import("@ai-sdk/replicate");

    return createReplicate({ apiToken: apiToken ?? process.env.REPLICATE_API_TOKEN });
};

// ── Fireworks provider factory (image) ──────────────────────────────────────
// Dynamic import to avoid loading @ai-sdk/fireworks at module-analysis time.

/** Create a Fireworks provider instance, optionally with a user-supplied API key (BYOK). */
export const createFireworksProvider = async (apiKey?: string) => {
    const { createFireworks } = await import("@ai-sdk/fireworks");

    return createFireworks({ apiKey: apiKey ?? process.env.FIREWORKS_API_KEY });
};

// ── Black Forest Labs provider factory (image) ─────────────────────────────
// Dynamic import to avoid loading @ai-sdk/black-forest-labs at module-analysis time.

/** Create a BFL provider instance, optionally with a user-supplied API key (BYOK). */
export const createBflProvider = async (apiKey?: string) => {
    const { createBlackForestLabs } = await import("@ai-sdk/black-forest-labs");

    return createBlackForestLabs({ apiKey: apiKey ?? process.env.BFL_API_KEY });
};

// ── Kling AI provider factory (video) ──────────────────────────────────────
// Dynamic import to avoid loading @ai-sdk/klingai at module-analysis time.
// NOTE: Kling AI uses accessKey/secretKey authentication (not a single API key).

/** Create a Kling AI provider instance, optionally with user-supplied credentials (BYOK). */
export const createKlingaiProvider = async (credentials?: { accessKey?: string; secretKey?: string }) => {
    const { createKlingAI } = await import("@ai-sdk/klingai");

    return createKlingAI({
        accessKey: credentials?.accessKey ?? process.env.KLINGAI_ACCESS_KEY,
        secretKey: credentials?.secretKey ?? process.env.KLINGAI_SECRET_KEY,
    });
};

// ── MIME type constants ───────────────────────────────────────────────────────

const DEFAULT_FILE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"] as const;
const XAI_FILE_MIME_TYPES = DEFAULT_FILE_MIME_TYPES;

// ── MODEL_REGISTRY — single source of truth ──────────────────────────────────

/**
 * All models in one place. To add or modify a model, edit this array only.
 *
 * Rules:
 *  - Set listed: true + slug/name/desc/displayProvider/tier to show on marketing pages.
 *  - Set enabled: false to hide from BOTH the picker and marketing catalog.
 *  - Set provider: "external" for models we don't have API access to (marketing only).
 *    TODO(owner): /models lists 36 of these (4 text, 15 image, 17 video) next to models the chat can run. As models
 *    are added, give each its real provider and `modelApiId`, or set `enabled: false` if it is not coming.
 *  - Never write "vision" in filterCapabilities: `supportsImages: true` yields it (see MODEL_REGISTRY).
 */
const REGISTRY_ENTRIES: ModelDefinition[] = [
    // ── OpenRouter — Free / Misc ──────────────────────────────────
    {
        contextOptions: { recentMessages: 10 },
        enabled: true,
        id: "openrouter/free",
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "openrouter/free",
        name: "Free Models Router",
        provider: "openrouter",
    },
    {
        contextOptions: { recentMessages: 10 },
        enabled: true,
        id: "meta-llama/llama-3.1-8b-instruct",
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "meta-llama/llama-3.1-8b-instruct",
        provider: "openrouter",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        contextOptions: { recentMessages: 10 },
        enabled: true,
        filterCapabilities: ["image_generation"],
        id: "google/gemini-2.5-flash-image",
        maxResolution: "2048x2048",
        maxRetries: 2,
        maxSteps: 5,
        mode: "image",
        modelApiId: "google/gemini-2.5-flash-image",
        provider: "openrouter",
        supportsNegativePrompt: false,
    },

    // ── Cloudflare Workers AI ────────────────────────────────────
    // Run on the gateway's `AI` binding: no provider key, and within the
    // account's daily free allocation. Ids match the gateway's routing
    // candidates (`services/llm-gateway/src/models.ts`).
    {
        contextOptions: { recentMessages: 10 },
        desc: "IBM's small, fast model on Workers AI",
        displayProvider: "IBM",
        enabled: true,
        id: "cf-granite-4.0-micro",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/ibm-granite/granite-4.0-h-micro",
        name: "Granite 4.0 Micro (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-granite-4.0-micro",
        tier: "budget",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "Z.ai's fast GLM model on Workers AI",
        displayProvider: "Z.ai",
        enabled: true,
        id: "cf-glm-4.7-flash",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/zai-org/glm-4.7-flash",
        name: "GLM 4.7 Flash (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-glm-4.7-flash",
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "OpenAI's open-weight 20B model on Workers AI",
        displayProvider: "OpenAI",
        enabled: true,
        id: "cf-gpt-oss-20b",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/openai/gpt-oss-20b",
        name: "gpt-oss-20b (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-gpt-oss-20b",
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "Meta's multimodal Llama 4 on Workers AI",
        displayProvider: "Meta",
        enabled: true,
        id: "cf-llama-4-scout",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/meta/llama-4-scout-17b-16e-instruct",
        name: "Llama 4 Scout (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-llama-4-scout",
        supportsImages: true,
        tier: "medium",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "Meta's Llama 3.3 70B on Workers AI",
        displayProvider: "Meta",
        enabled: true,
        id: "cf-llama-3.3-70b",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        name: "Llama 3.3 70B (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-llama-3.3-70b",
        tier: "medium",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "OpenAI's open-weight 120B model on Workers AI",
        displayProvider: "OpenAI",
        enabled: true,
        id: "cf-gpt-oss-120b",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/openai/gpt-oss-120b",
        name: "gpt-oss-120b (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-gpt-oss-120b",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "Mistral's multimodal small model on Workers AI",
        displayProvider: "Mistral",
        enabled: true,
        id: "cf-mistral-small-3.1",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/mistralai/mistral-small-3.1-24b-instruct",
        name: "Mistral Small 3.1 (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-mistral-small-3.1",
        supportsImages: true,
        tier: "medium",
    },
    {
        contextOptions: { recentMessages: 10 },
        contextWindow: 262_144,
        desc: "Qwen's reasoning and vision model on Workers AI",
        displayProvider: "Qwen",
        enabled: true,
        id: "cf-qwen3.8-27b",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/qwen/qwen3.8-27b",
        name: "Qwen3.8 27B (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-qwen3.8-27b",
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 10 },
        contextWindow: 256_000,
        desc: "Google's Gemma 4 reasoning and vision model on Workers AI",
        displayProvider: "Google",
        enabled: true,
        id: "cf-gemma-4-26b",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "@cf/google/gemma-4-26b-a4b-it",
        name: "Gemma 4 26B (Workers AI)",
        provider: "cloudflare",
        slug: "workers-ai-gemma-4-26b",
        supportsImages: true,
        tier: "budget",
    },

    // ── OpenRouter — Anthropic Claude ────────────────────────────
    {
        contextOptions: { recentMessages: 10 },
        desc: "Fast, affordable Claude model of the 4.5 generation",
        displayProvider: "Anthropic",
        enabled: true,
        id: "anthropic/claude-haiku-4.5",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "anthropic/claude-haiku-4.5",
        name: "Claude Haiku 4.5",
        provider: "openrouter",
        slug: "claude-haiku-4-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Updated balanced frontier model from Anthropic",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-sonnet-4.5",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "anthropic/claude-sonnet-4.5",
        name: "Claude Sonnet 4.5",
        provider: "openrouter",
        slug: "claude-sonnet-4-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Refined flagship model from Anthropic",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-opus-4.1",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "anthropic/claude-opus-4.1",
        name: "Claude Opus 4.1",
        provider: "openrouter",
        slug: "claude-opus-4-1",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Opus model of the 4.5 generation from Anthropic",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-opus-4.5",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "anthropic/claude-opus-4.5",
        name: "Claude Opus 4.5",
        provider: "openrouter",
        slug: "claude-opus-4-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Sonnet model of the 4.6 generation from Anthropic",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-sonnet-4.6",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "anthropic/claude-sonnet-4.6",
        name: "Claude Sonnet 4.6",
        provider: "openrouter",
        slug: "claude-sonnet-4-6",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Opus model of the 4.6 generation from Anthropic",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-opus-4.6",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "anthropic/claude-opus-4.6",
        name: "Claude Opus 4.6",
        provider: "openrouter",
        slug: "claude-opus-4-6",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },

    {
        contextOptions: { recentMessages: 10 },
        desc: "Fast, low-cost Claude model with a 1M-token context",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-haiku-5.5",
        isNew: true,
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "anthropic/claude-haiku-5.5",
        name: "Claude Haiku 5.5",
        provider: "openrouter",
        slug: "claude-haiku-5-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Previous Sonnet: speed and capability for everyday work",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-sonnet-5.5",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "anthropic/claude-sonnet-5.5",
        name: "Claude Sonnet 5.5",
        provider: "openrouter",
        slug: "claude-sonnet-5-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Anthropic's best balance of speed and intelligence",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-sonnet-5.6",
        isNew: true,
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "anthropic/claude-sonnet-5.6",
        name: "Claude Sonnet 5.6",
        provider: "openrouter",
        slug: "claude-sonnet-5-6",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Previous Opus for long-running coding and knowledge work",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-opus-5.5",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "anthropic/claude-opus-5.5",
        name: "Claude Opus 5.5",
        provider: "openrouter",
        slug: "claude-opus-5-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Anthropic's flagship for agentic coding and knowledge work",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-opus-5.6",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "anthropic/claude-opus-5.6",
        name: "Claude Opus 5.6",
        provider: "openrouter",
        slug: "claude-opus-5-6",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Anthropic's most capable model for demanding reasoning",
        displayProvider: "Anthropic",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "anthropic/claude-fable-5.2",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "anthropic/claude-fable-5.2",
        name: "Claude Fable 5.2",
        provider: "openrouter",
        slug: "claude-fable-5-2",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    // ── OpenRouter — DeepSeek ─────────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        desc: "Strong general-purpose and coding model from DeepSeek",
        displayProvider: "DeepSeek",
        enabled: true,
        id: "deepseek/deepseek-chat-v3-0324",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "deepseek/deepseek-chat-v3-0324",
        name: "DeepSeek V3",
        provider: "openrouter",
        slug: "deepseek-v3",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Improved general-purpose model from DeepSeek",
        displayProvider: "DeepSeek",
        enabled: true,
        id: "deepseek/deepseek-chat-v3.1",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "deepseek/deepseek-chat-v3.1",
        name: "DeepSeek V3.1",
        provider: "openrouter",
        slug: "deepseek-v3-1",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "DeepSeek V3.1 optimized for software engineering",
        displayProvider: "DeepSeek",
        enabled: true,
        filterCapabilities: ["coding"],
        id: "deepseek/deepseek-v3.1-terminus",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "deepseek/deepseek-v3.1-terminus",
        name: "DeepSeek V3.1 Terminus",
        provider: "openrouter",
        slug: "deepseek-v3-1-terminus",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Latest general-purpose model from DeepSeek",
        displayProvider: "DeepSeek",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "deepseek/deepseek-v3.2",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "deepseek/deepseek-v3.2",
        name: "DeepSeek V3.2",
        provider: "openrouter",
        slug: "deepseek-v3-2",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Updated open-source reasoning model from DeepSeek",
        displayProvider: "DeepSeek",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "deepseek/deepseek-r1-0528",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "deepseek/deepseek-r1-0528",
        name: "DeepSeek R1 0528",
        provider: "openrouter",
        slug: "deepseek-r1-0528",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "DeepSeek's experimental advanced chat LLM",
        displayProvider: "DeepSeek",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "deepseek/deepseek-v3.2-exp",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "deepseek/deepseek-v3.2-exp",
        name: "DeepSeek V3.2 Exp",
        provider: "openrouter",
        slug: "deepseek-v3-2-exp",
        tier: "high-quality",
    },

    // ── OpenRouter — Google Gemini ────────────────────────────────
    {
        contextOptions: { recentMessages: 10 },
        desc: "Affordable lightweight model from Google",
        displayProvider: "Google",
        enabled: true,
        id: "google/gemini-2.5-flash-lite",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "google/gemini-2.5-flash-lite",
        name: "Gemini 2.5 Flash Lite",
        provider: "openrouter",
        slug: "gemini-2-5-flash-lite",
        supportsAudioInput: true,
        supportsImages: true,
        tier: "budget",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Next-gen fast model preview from Google",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "google/gemini-3-flash-preview",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "google/gemini-3-flash-preview",
        name: "Gemini 3 Flash",
        provider: "openrouter",
        slug: "gemini-3-flash",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsAudioInput: true,
        supportsFileInput: true,
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 20 },
        desc: "Google's newest flagship with advanced reasoning",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "google/gemini-3.1-pro-preview",
        isPremium: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "google/gemini-3.1-pro-preview",
        name: "Gemini 3.1 Pro",
        provider: "openrouter",
        slug: "gemini-3-1-pro",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsAudioInput: true,
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },

    // ── OpenRouter — OpenAI ───────────────────────────────────────
    {
        contextOptions: { recentMessages: 15 },
        desc: "OpenAI's flagship frontier model",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "openai/gpt-5",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5",
        name: "GPT-5",
        provider: "openrouter",
        slug: "gpt-5",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 12 },
        // It runs the chats of o4-mini, which had this window; the model takes more (400K, the reply included).
        contextWindow: 200_000,
        desc: "Balanced GPT-5 family model from OpenAI",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "openai/gpt-5-mini",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "openai/gpt-5-mini",
        name: "GPT-5 Mini",
        provider: "openrouter",
        slug: "gpt-5-mini",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 8 },
        desc: "Ultra-fast lightweight GPT-5 model from OpenAI",
        displayProvider: "OpenAI",
        enabled: true,
        id: "openai/gpt-5-nano",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "openai/gpt-5-nano",
        name: "GPT-5 Nano",
        provider: "openrouter",
        slug: "gpt-5-nano",
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 15 },
        // It runs the chats of o3, which had this window; the model takes more (400K, the reply included).
        contextWindow: 200_000,
        desc: "Refined GPT-5 update from OpenAI",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "openai/gpt-5.1",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.1",
        name: "GPT-5.1",
        provider: "openrouter",
        reasonsOnRequest: true,
        slug: "gpt-5-1",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Latest GPT-5 series model from OpenAI",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "openai/gpt-5.2",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.2",
        name: "GPT-5.2",
        provider: "openrouter",
        slug: "gpt-5-2",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 20 },
        desc: "OpenAI's most capable premium model",
        displayProvider: "OpenAI",
        enabled: true,
        id: "openai/gpt-5.2-pro",
        isPremium: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.2-pro",
        name: "GPT-5.2 Pro",
        provider: "openrouter",
        slug: "gpt-5-2-pro",
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "OpenAI's advanced instruction-following LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "openai/gpt-4.1",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-4.1",
        name: "GPT-4.1",
        provider: "openrouter",
        slug: "gpt-4-1",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "OpenAI's small LLM",
        displayProvider: "OpenAI",
        enabled: true,
        id: "openai/gpt-4.1-mini",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "openai/gpt-4.1-mini",
        name: "GPT-4.1 Mini",
        provider: "openrouter",
        slug: "gpt-4-1-mini",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 8 },
        desc: "OpenAI's smallest LLM",
        displayProvider: "OpenAI",
        enabled: true,
        id: "openai/gpt-4.1-nano",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "openai/gpt-4.1-nano",
        name: "GPT-4.1 Nano",
        provider: "openrouter",
        slug: "gpt-4-1-nano",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "budget",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "OpenAI's advanced coding LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning", "coding"],
        id: "openai/gpt-5.1-codex",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.1-codex",
        name: "GPT-5.1 Codex",
        provider: "openrouter",
        slug: "gpt-5-1-codex",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "OpenAI's compact coding LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning", "coding"],
        id: "openai/gpt-5.1-codex-mini",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "openai/gpt-5.1-codex-mini",
        name: "GPT-5.1 Codex Mini",
        provider: "openrouter",
        slug: "gpt-5-1-codex-mini",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 20 },
        desc: "OpenAI's most capable coding LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning", "coding"],
        id: "openai/gpt-5.1-codex-max",
        isPremium: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.1-codex-max",
        name: "GPT-5.1 Codex Max",
        provider: "openrouter",
        slug: "gpt-5-1-codex-max",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "OpenAI's latest advanced coding LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning", "coding"],
        id: "openai/gpt-5.2-codex",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.2-codex",
        name: "GPT-5.2 Codex",
        provider: "openrouter",
        slug: "gpt-5-2-codex",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "OpenAI's newest coding LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning", "coding"],
        id: "openai/gpt-5.3-codex",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "openai/gpt-5.3-codex",
        name: "GPT-5.3 Codex",
        provider: "openrouter",
        slug: "gpt-5-3-codex",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "OpenAI's small open-source LLM",
        displayProvider: "OpenAI",
        enabled: true,
        id: "openai/gpt-oss-20b",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "openai/gpt-oss-20b",
        name: "GPT OSS 20B",
        provider: "openrouter",
        slug: "gpt-oss-20b",
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "OpenAI's advanced open-source LLM",
        displayProvider: "OpenAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "openai/gpt-oss-120b",
        listed: true,
        maxRetries: 3,
        maxSteps: 8,
        modelApiId: "openai/gpt-oss-120b",
        name: "GPT OSS 120B",
        provider: "openrouter",
        slug: "gpt-oss-120b",
        tier: "high-quality",
    },

    // ── OpenRouter — Alibaba Qwen ─────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        desc: "Coding-specialized model from Alibaba",
        displayProvider: "Alibaba",
        enabled: true,
        filterCapabilities: ["coding"],
        id: "qwen/qwen3-coder",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "qwen/qwen3-coder",
        name: "Qwen3 Coder",
        provider: "openrouter",
        slug: "qwen3-coder",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Balanced 32B model from Alibaba",
        displayProvider: "Alibaba",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "qwen/qwen3-32b",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "qwen/qwen3-32b",
        name: "Qwen3 32B",
        provider: "openrouter",
        slug: "qwen3-32b-or",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Alibaba's advanced coding LLM",
        displayProvider: "Alibaba",
        enabled: true,
        filterCapabilities: ["coding"],
        id: "qwen/qwen3-coder-30b-a3b-instruct",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "qwen/qwen3-coder-30b-a3b-instruct",
        name: "Qwen3 Coder 30B",
        provider: "openrouter",
        slug: "qwen3-coder-30b",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Alibaba's next-gen coding LLM",
        displayProvider: "Alibaba",
        enabled: true,
        filterCapabilities: ["reasoning", "coding"],
        id: "qwen/qwen3-coder-next",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "qwen/qwen3-coder-next",
        name: "Qwen3 Coder Next",
        provider: "openrouter",
        slug: "qwen3-coder-next",
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Alibaba's latest flagship LLM",
        displayProvider: "Alibaba",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "qwen/qwen3.5-397b-a17b",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "qwen/qwen3.5-397b-a17b",
        name: "Qwen3.5 397B",
        provider: "openrouter",
        slug: "qwen3-5-397b",
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Qwen's advanced instruct LLM",
        displayProvider: "Alibaba",
        enabled: true,
        id: "qwen/qwen3-next-80b-a3b-instruct",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "qwen/qwen3-next-80b-a3b-instruct",
        name: "Qwen3 Next 80B",
        provider: "openrouter",
        slug: "qwen3-next-80b",
        tier: "high-quality",
    },

    // ── OpenRouter — MiniMax ──────────────────────────────────────
    {
        contextOptions: { recentMessages: 15 },
        contextWindow: 65_536,
        desc: "MiniMax's most capable reasoning LLM",
        displayProvider: "MiniMax",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "minimax/minimax-m2.5",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "minimax/minimax-m2.5",
        name: "MiniMax M2.5",
        provider: "openrouter",
        slug: "minimax-m2-5",
        tier: "frontier",
    },

    // ── OpenRouter — Moonshot AI (Kimi) ───────────────────────────
    {
        contextOptions: { recentMessages: 15 },
        desc: "MoonShot AI's latest vision-enabled LLM",
        displayProvider: "Moonshot",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "moonshotai/kimi-k2.5",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "moonshotai/kimi-k2.5",
        name: "Kimi K2.5",
        provider: "openrouter",
        slug: "kimi-k2-5",
        supportsImages: true,
        tier: "frontier",
    },

    // ── OpenRouter — Meta Llama ───────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        desc: "Capable open-source model from Meta",
        displayProvider: "Meta",
        enabled: true,
        id: "meta-llama/llama-3.3-70b-instruct",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "meta-llama/llama-3.3-70b-instruct",
        name: "Llama 3.3 70B",
        provider: "openrouter",
        slug: "llama-3-3-70b",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Multimodal open-source model from Meta",
        displayProvider: "Meta",
        enabled: true,
        id: "meta-llama/llama-4-maverick",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "meta-llama/llama-4-maverick",
        name: "Llama 4 Maverick",
        provider: "openrouter",
        slug: "llama-4-maverick",
        supportsImages: true,
        tier: "high-quality",
    },

    // ── OpenRouter — Z.AI (GLM) ───────────────────────────────────
    {
        contextOptions: { recentMessages: 10 },
        desc: "Fast and efficient model from Z.AI",
        displayProvider: "Z.AI",
        enabled: true,
        id: "z-ai/glm-4.5-air",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "z-ai/glm-4.5-air",
        name: "GLM 4.5 Air",
        provider: "openrouter",
        slug: "glm-4-5-air",
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Updated general-purpose model from Z.AI",
        displayProvider: "Z.AI",
        enabled: true,
        id: "z-ai/glm-4.6",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "z-ai/glm-4.6",
        name: "GLM 4.6",
        provider: "openrouter",
        slug: "glm-4-6",
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Updated vision model from Z.AI",
        displayProvider: "Z.AI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "z-ai/glm-4.6v",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "z-ai/glm-4.6v",
        name: "GLM 4.6v",
        provider: "openrouter",
        slug: "glm-4-6v",
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Z.AI's most capable frontier model",
        displayProvider: "Z.AI",
        enabled: true,
        id: "z-ai/glm-4.7",
        listed: true,
        maxRetries: 3,
        maxSteps: 8,
        modelApiId: "z-ai/glm-4.7",
        name: "GLM 4.7",
        provider: "openrouter",
        slug: "glm-4-7",
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 12 },
        desc: "Zhipu AI's latest fast vision reasoning LLM",
        displayProvider: "Z.AI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "z-ai/glm-4.7-flash",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "z-ai/glm-4.7-flash",
        name: "GLM 4.7 Flash",
        provider: "openrouter",
        slug: "glm-4-7-flash",
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Zhipu AI's most powerful LLM",
        displayProvider: "Z.AI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "z-ai/glm-5",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "z-ai/glm-5",
        name: "GLM 5",
        provider: "openrouter",
        slug: "glm-5",
        tier: "frontier",
    },

    // ── xAI ──────────────────────────────────────────────────────
    {
        contextOptions: { recentMessages: 15 },
        desc: "xAI's greatest and fastest multimodel LLM",
        displayProvider: "xAI",
        enabled: true,
        id: "grok-4-1-fast",
        isNew: true,
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "grok-4-1-fast",
        name: "Grok 4.1 Fast",
        provider: "xai",
        slug: "grok-4-1-fast",
        supportedMimeTypes: [...XAI_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 20 },
        desc: "Frontier model of the Grok 4 generation with advanced reasoning",
        displayProvider: "xAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "grok-4-1",
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "grok-4-1",
        name: "Grok 4",
        provider: "xai",
        slug: "grok-4",
        supportedMimeTypes: [...XAI_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },
    {
        contextOptions: { recentMessages: 10 },
        desc: "xAI's recent smallest LLM",
        displayProvider: "xAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "grok-3-mini",
        listed: true,
        maxRetries: 2,
        maxSteps: 5,
        modelApiId: "grok-3-mini",
        name: "Grok 3 Mini",
        provider: "xai",
        slug: "grok-3-mini",
        supportedMimeTypes: [...XAI_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "fast",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Capable balanced model from xAI with vision support",
        displayProvider: "xAI",
        enabled: true,
        id: "grok-3",
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "grok-3",
        name: "Grok 3",
        provider: "xai",
        slug: "grok-3",
        supportedMimeTypes: [...XAI_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },

    // ── OpenRouter — xAI ─────────────────────────────────────────
    {
        contextOptions: { recentMessages: 15 },
        contextWindow: 1_000_000,
        desc: "xAI's model with a 1M-token context and adjustable reasoning",
        displayProvider: "xAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "x-ai/grok-4.3",
        isNew: true,
        listed: true,
        maxRetries: 2,
        maxSteps: 8,
        modelApiId: "x-ai/grok-4.3",
        name: "Grok 4.3",
        provider: "openrouter",
        slug: "grok-4-3",
        supportedMimeTypes: [...XAI_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        contextWindow: 500_000,
        desc: "xAI's flagship model, which always reasons before it answers",
        displayProvider: "xAI",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "x-ai/grok-4.7",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "x-ai/grok-4.7",
        name: "Grok 4.7",
        provider: "openrouter",
        slug: "grok-4-7",
        supportedMimeTypes: [...XAI_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },

    // ── OpenRouter — Mistral ────────────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        desc: "Mistral's mini-model 14B multi-modal LLM",
        displayProvider: "Mistral",
        enabled: true,
        id: "mistralai/ministral-14b-2512",
        isNew: true,
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "mistralai/ministral-14b-2512",
        name: "Ministral 3 14B",
        provider: "openrouter",
        slug: "ministral-3-14b",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "high-quality",
    },
    {
        contextOptions: { recentMessages: 15 },
        desc: "Mistral's latest and greatest large multi-modal LLM",
        displayProvider: "Mistral",
        enabled: true,
        id: "mistralai/mistral-large-2512",
        isNew: true,
        listed: true,
        maxRetries: 3,
        maxSteps: 10,
        modelApiId: "mistralai/mistral-large-2512",
        name: "Mistral Large 3",
        provider: "openrouter",
        slug: "mistral-large-3",
        supportedMimeTypes: [...DEFAULT_FILE_MIME_TYPES],
        supportsFileInput: true,
        supportsImages: true,
        tier: "frontier",
    },

    // ── OpenRouter — Cohere ─────────────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        desc: "Cohere's advanced command LLM",
        displayProvider: "Cohere",
        enabled: true,
        id: "cohere/command-a",
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "cohere/command-a",
        name: "Command A",
        provider: "openrouter",
        slug: "command-a",
        tier: "high-quality",
    },

    // ── OpenRouter — ByteDance Seed ─────────────────────────────────
    {
        contextOptions: { recentMessages: 10 },
        desc: "ByteDance's compact and efficient reasoning model",
        displayProvider: "ByteDance",
        enabled: true,
        filterCapabilities: ["reasoning"],
        id: "bytedance-seed/seed-2.0-mini",
        isNew: true,
        listed: true,
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "bytedance-seed/seed-2.0-mini",
        name: "Seed 2.0 Mini",
        provider: "openrouter",
        slug: "seed-2-0-mini",
        supportsImages: true,
        tier: "fast",
    },

    // ── Groq ─────────────────────────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        displayProvider: "Moonshot",
        enabled: true,
        id: "kimi-k2-instruct",
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "kimi-k2-instruct",
        provider: "groq",
        supportsImages: true,
        supportsToolCalling: false,
    },
    {
        contextOptions: { recentMessages: 15 },
        displayProvider: "Meta",
        enabled: true,
        id: "llama-4-scout-17b",
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "meta-llama/llama-4-scout-17b-16e-instruct",
        provider: "groq",
        supportsImages: true,
    },
    {
        contextOptions: { recentMessages: 12 },
        displayProvider: "OpenAI",
        enabled: true,
        id: "gpt-oss-20b",
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "gpt-oss-20b",
        provider: "groq",
        supportsImages: true,
    },
    {
        contextOptions: { recentMessages: 15 },
        displayProvider: "OpenAI",
        enabled: true,
        id: "gpt-oss-120b",
        maxRetries: 3,
        maxSteps: 8,
        modelApiId: "gpt-oss-120b",
        provider: "groq",
        supportsImages: true,
    },
    {
        contextOptions: { recentMessages: 12 },
        displayProvider: "Qwen",
        enabled: true,
        id: "qwen3-32b",
        maxRetries: 2,
        maxSteps: 6,
        modelApiId: "qwen3-32b",
        provider: "groq",
        supportsImages: true,
    },

    // ── Requesty ─────────────────────────────────────────────────
    {
        contextOptions: { recentMessages: 12 },
        displayProvider: "OpenAI",
        enabled: true,
        id: "gpt-4",
        modelApiId: "gpt-4",
        provider: "requesty",
    },

    // ── FAL — Image generation ────────────────────────────────────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
        avgLatencyMs: 1500,
        costPerImageMicrodollars: 3000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["image_generation"],
        gatewayKey: "flux-schnell",
        id: "fal-ai/flux-schnell",
        maxResolution: "1024x1024",
        mode: "image",
        modelApiId: "fal-ai/flux/schnell",
        provider: "fal",
    },
    {
        aspectRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "21:9"],
        avgLatencyMs: 3000,
        costPerImageMicrodollars: 25_000,
        desc: "Fast model. Best for LoRAs",
        displayProvider: "Black Forest Labs",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["image_generation"],
        gatewayKey: "flux-dev",
        id: "fal-ai/flux-dev",
        listed: true,
        maxResolution: "1536x1536",
        mode: "image",
        modelApiId: "fal-ai/flux/dev",
        name: "Flux",
        provider: "fal",
        slug: "flux",
        supportsNegativePrompt: true,
        tier: "fast",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "21:9"],
        avgLatencyMs: 3000,
        costPerImageMicrodollars: 40_000,
        // Gateway-only — picker uses fal-ai/flux-pro for the "Flux 1.1 Pro" slot
        enabled: false,
        filterCapabilities: ["image_generation"],
        gatewayKey: "flux-pro-1.1",
        id: "fal-ai/flux-pro/v1.1",
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "fal-ai/flux-pro/v1.1",
        provider: "fal",
    },
    {
        aspectRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "21:9"],
        avgLatencyMs: 3000,
        desc: "Advanced yet efficient model from BFL",
        displayProvider: "Black Forest Labs",
        enabled: true,
        filterCapabilities: ["image_generation"],
        id: "fal-ai/flux-pro",
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "fal-ai/flux-pro",
        name: "Flux 1.1 Pro",
        provider: "fal",
        slug: "flux-1-1-pro",
        supportsNegativePrompt: true,
        tier: "high-quality",
    },
    {
        aspectRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "21:9"],
        avgLatencyMs: 4000,
        costPerImageMicrodollars: 60_000,
        desc: "BFL's highest quality text-to-image model — up to 2K resolution with improved photorealism",
        displayProvider: "Black Forest Labs",
        enabled: true,
        filterCapabilities: ["image_generation"],
        gatewayKey: "flux-pro-ultra",
        id: "fal-ai/flux-pro/v1.1-ultra",
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "fal-ai/flux-pro/v1.1-ultra",
        name: "Flux 1.1 Pro Ultra",
        provider: "fal",
        slug: "flux-1-1-pro-ultra",
        supportsNegativePrompt: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["1:1"],
        avgLatencyMs: 1000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["image_generation"],
        id: "fal-ai/sdxl-lightning",
        maxResolution: "1024x1024",
        mode: "image",
        modelApiId: "fal-ai/fast-lightning-sdxl",
        provider: "fal",
        supportsNegativePrompt: false,
    },
    {
        aspectRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "21:9"],
        avgLatencyMs: 5000,
        desc: "Medium quality model by Black Forest",
        displayProvider: "Black Forest Labs",
        enabled: true,
        filterCapabilities: ["image_generation"],
        id: "fal-ai/flux-2-pro",
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "fal-ai/flux-2-pro",
        name: "Flux 2 Pro",
        provider: "fal",
        slug: "flux-2-pro",
        supportsNegativePrompt: true,
        tier: "medium",
    },
    {
        avgLatencyMs: 4000,
        characterRefModes: ["face", "style", "composition"],
        desc: "Most versatile intelligent model",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["img2img", "character_ref"],
        id: "fal-ai/nano-banana",
        listed: true,
        maxReferenceImages: 4,
        mode: "image",
        modelApiId: "fal-ai/nano-banana",
        name: "Nano Banana",
        provider: "fal",
        slug: "nano-banana",
        supportsCharacterRef: true,
        supportsImg2Img: true,
        supportsNegativePrompt: true,
        tier: "high-quality",
    },
    {
        avgLatencyMs: 5000,
        characterRefModes: ["face", "style", "composition"],
        desc: "Google's state-of-the-art image generation and editing model",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["img2img", "character_ref"],
        id: "fal-ai/nano-banana-pro",
        isPremium: true,
        listed: true,
        maxReferenceImages: 4,
        mode: "image",
        modelApiId: "fal-ai/nano-banana-pro",
        name: "Nano Banana Pro",
        provider: "fal",
        slug: "nano-banana-pro",
        supportsCharacterRef: true,
        supportsImg2Img: true,
        supportsNegativePrompt: true,
        tier: "frontier",
    },
    {
        avgLatencyMs: 3000,
        characterRefModes: ["face", "style", "composition"],
        desc: "Google's new state-of-the-art fast image generation and editing model",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["img2img", "character_ref"],
        id: "fal-ai/nano-banana-2",
        isNew: true,
        listed: true,
        maxReferenceImages: 4,
        mode: "image",
        modelApiId: "fal-ai/nano-banana-2",
        name: "Nano Banana 2",
        provider: "fal",
        slug: "nano-banana-2",
        supportsCharacterRef: true,
        supportsImg2Img: true,
        supportsNegativePrompt: true,
        tier: "frontier",
    },
    {
        // The gateway forwards `size` unrestricted and fal always runs at high quality, so price the largest
        // documented tier (fal pricing table: $0.401 at 3840x2160). Smaller sizes are over-billed, not under-billed.
        costPerImageMicrodollars: 401_000,
        desc: "OpenAI's GPT Image 2 text-to-image model",
        displayProvider: "OpenAI",
        enabled: true,
        gatewayKey: "fal/gpt-image-2",
        id: "fal/gpt-image-2",
        listed: true,
        mode: "image",
        modelApiId: "openai/gpt-image-2",
        name: "GPT Image 2",
        provider: "fal",
        slug: "gpt-image-2",
        tier: "frontier",
    },
    {
        // Default image_size is auto_2K, which lands in the $0.135 tier (fal pricing: up to 2048x2048).
        costPerImageMicrodollars: 135_000,
        desc: "ByteDance's Seedream 5.0 Pro text-to-image model, up to 2K output",
        displayProvider: "ByteDance",
        enabled: true,
        gatewayKey: "fal/seedream-5-pro",
        id: "fal/seedream-5-pro",
        listed: true,
        mode: "image",
        modelApiId: "bytedance/seedream/v5/pro/text-to-image",
        name: "Seedream 5.0 Pro",
        provider: "fal",
        slug: "seedream-5-pro",
        tier: "frontier",
    },
    {
        // Token-priced on fal (no per-image price), so no gatewayKey or cost: the gateway catalog cannot list it.
        desc: "Speed tier of Nano Banana 2 for fast text-to-image generation",
        displayProvider: "Google",
        enabled: true,
        id: "fal/nano-banana-2-lite",
        listed: true,
        mode: "image",
        modelApiId: "google/nano-banana-2-lite",
        name: "Nano Banana 2 Lite",
        provider: "fal",
        slug: "nano-banana-2-lite",
        tier: "fast",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        costPerImageMicrodollars: 40_000,
        desc: "Recraft's text-to-image model with long text generation, vector art, and brand-style images",
        displayProvider: "Recraft",
        enabled: true,
        filterCapabilities: ["image_generation"],
        gatewayKey: "recraft-v3",
        id: "fal-ai/recraft/v3/text-to-image",
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "fal-ai/recraft/v3/text-to-image",
        name: "Recraft V3",
        provider: "fal",
        slug: "recraft-v3",
        tier: "high-quality",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 6000,
        desc: "Recraft V4 Pro — true visual taste for brand systems and production-ready workflows",
        displayProvider: "Recraft",
        enabled: true,
        filterCapabilities: ["image_generation"],
        id: "fal-ai/recraft/v4/pro/text-to-image",
        isNew: true,
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "fal-ai/recraft/v4/pro/text-to-image",
        name: "Recraft V4",
        provider: "fal",
        slug: "recraft-v4",
        tier: "frontier",
    },

    // ── FAL — Video generation ────────────────────────────────────
    {
        aspectRatios: ["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "2:1", "21:9", "9:20"],
        avgLatencyMs: 60_000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["image_generation"],
        id: "fal-ai/mochi-v1",
        isPremium: true,
        maxDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/mochi-v1",
        provider: "fal",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        desc: "Latest medium quality model from ByteDance with audio generation and end frame support",
        displayProvider: "ByteDance",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/bytedance/seedance/v1.5/pro/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/bytedance/seedance/v1.5/pro/text-to-video",
        name: "Seedance 1.5 Pro",
        provider: "fal",
        slug: "seedance-1-5-pro",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/bytedance/seedance/v1.5/pro/image-to-video",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/bytedance/seedance/v1.5/pro/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 60_000,
        desc: "Faster, cheaper Seedance 1.5 variant from ByteDance",
        displayProvider: "ByteDance",
        // Hidden: fal's model page for this endpoint loads with no model on it, so calls are expected to fail. Re-enable once fal lists it.
        enabled: false,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/bytedance/seedance/v1.5/lite/text-to-video",
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/bytedance/seedance/v1.5/lite/text-to-video",
        name: "Seedance 1.5 Lite",
        provider: "fal",
        slug: "seedance-1-5-lite",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "fast",
    },
    {
        avgLatencyMs: 60_000,
        // Hidden: fal's model page for this endpoint loads with no model on it, so calls are expected to fail. Re-enable once fal lists it.
        enabled: false,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/bytedance/seedance/v1.5/lite/image-to-video",
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/bytedance/seedance/v1.5/lite/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 110_000,
        desc: "ByteDance Seedance 2.0 — next-gen high-quality video with end-frame and reference support",
        displayProvider: "ByteDance",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/bytedance/seedance-2.0/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "bytedance/seedance-2.0/text-to-video",
        name: "Seedance 2.0",
        provider: "fal",
        slug: "seedance-2-0",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 70_000,
        desc: "Faster, cheaper Seedance 2.0 variant — quick iterations at high quality",
        displayProvider: "ByteDance",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/bytedance/seedance-2.0/fast/text-to-video",
        listed: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "bytedance/seedance-2.0/fast/text-to-video",
        name: "Seedance 2.0 Fast",
        provider: "fal",
        slug: "seedance-2-0-fast",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "fast",
    },
    {
        avgLatencyMs: 110_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/bytedance/seedance-2.0/reference-to-video",
        isPremium: true,
        maxReferenceAudios: 3,
        maxReferenceImages: 4,
        maxReferenceVideos: 3,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "bytedance/seedance-2.0/reference-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 70_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/bytedance/seedance-2.0/fast/reference-to-video",
        maxReferenceAudios: 3,
        maxReferenceImages: 4,
        maxReferenceVideos: 3,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "bytedance/seedance-2.0/fast/reference-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16"],
        desc: "Google's Gemini Omni Flash 1.1 reference-to-video, guided by images and short reference videos",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["text_to_video", "image_to_video"],
        id: "fal/gemini-omni-flash-1-1-reference",
        maxReferenceImages: 4,
        maxReferenceVideos: 3,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "google/gemini-omni-flash/v1.1/reference-to-video",
        provider: "fal",
        supportsImageToVideo: true,
        supportsTextToVideo: true,
    },
    {
        desc: "xAI's Grok Imagine 1.5 image-to-video model",
        displayProvider: "xAI",
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal/grok-imagine-video-1-5",
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "xai/grok-imagine-video/v1.5/image-to-video",
        provider: "fal",
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1", "4:5", "5:2"],
        avgLatencyMs: 90_000,
        desc: "Pika Labs 2.2 — narrative-focused video model with strong storytelling and motion control",
        displayProvider: "Pika",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/pika/v2.2/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/pika/v2.2/text-to-video",
        name: "Pika 2.2",
        provider: "fal",
        slug: "pika-v2-2",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/pika/v2.2/image-to-video",
        isPremium: true,
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/pika/v2.2/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 45_000,
        desc: "Lightricks LTX — fast open-source video model, low latency",
        displayProvider: "Lightricks",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/ltx-video",
        listed: true,
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/ltx-video",
        name: "LTX Video",
        provider: "fal",
        slug: "ltx-video",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "fast",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/kling-video/v1.5/pro",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v1.5/pro/text-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        avgLatencyMs: 120_000,
        costPerSecondMicrodollars: 75_000,
        enabled: true,
        filterCapabilities: ["text_to_video"],
        gatewayAllowedPassthrough: ["loop"],
        gatewayCreated: 1_710_000_000,
        gatewayDescription: "Luma's first-generation text-to-video model. Good for cinematic, dreamy clips.",
        gatewayEstimatedLatencySeconds: 120,
        gatewayKey: "fal/luma-dream-machine",
        gatewayModelApiId: "luma-dream-machine",
        gatewayPricingSkus: { "per-video-second": "0.075" },
        gatewaySupportedResolutions: ["720p"],
        gatewaySupportedSizes: ["1280x720", "720x1280", "720x720"],
        id: "fal-ai/luma-dream-machine",
        isPremium: true,
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/luma-dream-machine",
        name: "Luma Dream Machine",
        provider: "fal",
        supportedFps: [24],
        supportsTextToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        avgLatencyMs: 90_000,
        costPerSecondMicrodollars: 120_000,
        desc: "Luma's second-generation video model — realistic visuals with natural, coherent motion",
        displayProvider: "Luma",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        gatewayAllowedPassthrough: ["loop"],
        gatewayCreated: 1_730_000_000,
        gatewayDescription: "Luma's second-generation video model with stronger prompt adherence and motion.",
        gatewayEstimatedLatencySeconds: 90,
        gatewayKey: "fal/luma-ray-2",
        gatewayModelApiId: "luma-ray-2",
        gatewayPricingSkus: { "per-video-second": "0.12", "per-video-second-1080p": "0.18" },
        gatewaySupportedResolutions: ["720p", "1080p"],
        gatewaySupportedSizes: ["1920x1080", "1080x1920", "1280x720", "720x1280"],
        id: "fal-ai/luma-dream-machine/ray-2",
        isPremium: true,
        listed: true,
        maxVideoDuration: 9,
        mode: "video",
        modelApiId: "fal-ai/luma-dream-machine/ray-2",
        name: "Luma Ray 2",
        provider: "fal",
        slug: "ray-2",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 60_000,
        costPerSecondMicrodollars: 60_000,
        // Gateway-only — faster, lower-cost Ray 2 variant
        enabled: false,
        filterCapabilities: ["text_to_video"],
        gatewayAllowedPassthrough: ["loop"],
        gatewayCreated: 1_730_000_000,
        gatewayDescription: "Faster, lower-cost variant of Ray 2 — trades quality for latency.",
        gatewayEstimatedLatencySeconds: 60,
        gatewayKey: "fal/luma-ray-2-flash",
        gatewayModelApiId: "luma-ray-2-flash",
        gatewayPricingSkus: { "per-video-second": "0.06" },
        gatewaySupportedResolutions: ["720p"],
        gatewaySupportedSizes: ["1280x720", "720x1280", "720x720"],
        id: "fal-ai/luma-ray-2-flash",
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/luma-dream-machine/ray-2-flash",
        name: "Luma Ray 2 Flash",
        provider: "fal",
        supportedFps: [24],
        supportsTextToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        desc: "MiniMax Video-01 Live — high-quality model optimized for animating people",
        displayProvider: "MiniMax",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/minimax/video-01-live",
        isPremium: true,
        listed: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/video-01-live",
        name: "Video-01-Live",
        provider: "fal",
        slug: "01-live",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/cogvideox",
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/cogvideox-5b",
        provider: "fal",
        supportedFps: [24],
        supportsTextToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        costPerSecondMicrodollars: 100_000,
        enabled: true,
        filterCapabilities: ["text_to_video"],
        gatewayAllowedPassthrough: [],
        gatewayCreated: 1_725_000_000,
        gatewayDescription: "MiniMax's text-to-video model with strong physical realism.",
        gatewayEstimatedLatencySeconds: 150,
        gatewayKey: "fal/minimax-video-01",
        gatewayModelApiId: "minimax-video-01",
        gatewayPricingSkus: { "per-video-second": "0.10" },
        gatewaySupportedResolutions: ["720p"],
        gatewaySupportedSizes: ["1280x720", "720x1280"],
        id: "fal-ai/minimax/video-01",
        isPremium: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/video-01",
        name: "MiniMax Video 01",
        provider: "fal",
        supportedFps: [24],
        supportsTextToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16"],
        avgLatencyMs: 200_000,
        costPerSecondMicrodollars: 80_000,
        // PAYMENT_BLOCKED: open-weight model without content filters; gateway-only
        enabled: false,
        filterCapabilities: ["text_to_video"],
        gatewayAllowedPassthrough: [],
        gatewayCreated: 1_733_000_000,
        gatewayDescription: "Tencent's open-source video model. Best for stylised motion.",
        gatewayEstimatedLatencySeconds: 200,
        gatewayKey: "fal/hunyuan-video",
        gatewayModelApiId: "hunyuan-video",
        gatewayPricingSkus: { "per-video-second": "0.08" },
        gatewaySupportedResolutions: ["720p"],
        gatewaySupportedSizes: ["1280x720", "720x1280"],
        id: "fal-ai/hunyuan-video",
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/hunyuan-video",
        name: "Hunyuan Video",
        provider: "fal",
        supportedFps: [24],
        supportsTextToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        enabled: false,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3.1/first-last-frame-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/first-last-frame-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3.1/reference-to-video",
        isPremium: true,
        maxReferenceImages: 3,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/reference-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 150_000,
        enabled: true,
        filterCapabilities: ["video_to_video"],
        id: "fal-ai/kling-video/o1/standard/video-to-video/edit",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/kling-video/o1/standard/video-to-video/edit",
        provider: "fal",
        supportedFps: [24, 30],
    },

    // ── FAL — Veo 3.1 (text-to-video + image-to-video) ────────────
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 140_000,
        desc: "Google's most advanced AI video model with native audio and reference images",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/veo3.1",
        isPremium: true,
        listed: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1",
        name: "Veo 3.1",
        provider: "fal",
        slug: "veo-3-1",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 140_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3.1/image-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        desc: "Faster and more affordable version of Veo 3.1 with audio",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/veo3.1/fast",
        isPremium: true,
        listed: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/fast",
        name: "Veo 3.1 Fast",
        provider: "fal",
        slug: "veo-3-1-fast",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3.1/fast/image-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/fast/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3.1/fast/reference-to-video",
        isPremium: true,
        maxReferenceImages: 3,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/fast/reference-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        enabled: false,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3.1/fast/first-last-frame-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3.1/fast/first-last-frame-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },

    // ── FAL — Kling 2.5 Turbo (text-to-video + image-to-video) ────
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 130_000,
        desc: "Top-tier Kling text-to-video with unparalleled motion fluidity",
        displayProvider: "Kling",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/kling-video/v2.5-turbo/pro/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v2.5-turbo/pro/text-to-video",
        name: "Kling 2.5 Turbo",
        provider: "fal",
        slug: "kling-2-5-turbo",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 130_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/v2.5-turbo/pro/image-to-video",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v2.5-turbo/pro/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },

    // ── FAL — Kling 3.0 (text-to-video + image-to-video) ──────────
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 160_000,
        desc: "Latest frontier Kling model with native audio and extended durations",
        displayProvider: "Kling",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/kling-video/v3/4k/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v3/4k/text-to-video",
        name: "Kling 3.0",
        provider: "fal",
        slug: "kling-3-0",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 140_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/v3/pro/image-to-video",
        isPremium: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v3/pro/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 160_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/v3/4k/image-to-video",
        isPremium: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v3/4k/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },

    // ── FAL — Kling o3 (text-to-video + image-to-video + reference-to-video) ──
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 180_000,
        desc: "Advanced reasoning Kling video model with native 4K output",
        displayProvider: "Kling",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/kling-video/o3/4k/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/o3/4k/text-to-video",
        name: "Kling o3",
        provider: "fal",
        slug: "kling-o3",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 130_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/o3/standard/image-to-video",
        isPremium: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/o3/standard/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 180_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/o3/4k/image-to-video",
        isPremium: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/o3/4k/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 180_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/o3/4k/reference-to-video",
        isPremium: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "fal-ai/kling-video/o3/4k/reference-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },

    // ── FAL — Veo 2 (text-to-video + image-to-video) ──────────────
    {
        aspectRatios: ["16:9", "9:16"],
        avgLatencyMs: 150_000,
        desc: "Google Veo 2 — high-quality cinematic video generation",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/veo2",
        isPremium: true,
        listed: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo2",
        name: "Veo 2",
        provider: "fal",
        slug: "veo-2",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        aspectRatios: ["16:9", "9:16"],
        avgLatencyMs: 150_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo2/image-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo2/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },

    // ── FAL — Veo 3 (text-to-video + image-to-video, Fast tier) ───
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 150_000,
        desc: "Google Veo 3 — frontier video generation with native audio",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/veo3",
        isPremium: true,
        listed: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3",
        name: "Veo 3",
        provider: "fal",
        slug: "veo-3",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 150_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3/image-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        desc: "Faster, more affordable Veo 3 variant with optional audio",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/veo3/fast",
        isPremium: true,
        listed: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3/fast",
        name: "Veo 3 Fast",
        provider: "fal",
        slug: "veo-3-fast",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "fast",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/veo3/fast/image-to-video",
        isPremium: true,
        maxVideoDuration: 8,
        mode: "video",
        modelApiId: "fal-ai/veo3/fast/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },

    // ── FAL — LTX-2 (image-to-video, open-weight) ─────────────────
    // PAYMENT_BLOCKED: open-weight model without content filters; gateway-only.
    // Marketing placeholder lives at `ext/ltx-2`; this entry exposes the I2V path
    // via the gateway for users who explicitly opt in to open-weight models.
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        costPerSecondMicrodollars: 40_000,
        enabled: false,
        filterCapabilities: ["image_to_video"],
        gatewayAllowedPassthrough: [],
        gatewayCreated: 1_733_500_000,
        gatewayDescription: "Lightricks LTX-2 19B — open-weight image-to-video with audio. Megapixel-based pricing.",
        gatewayEstimatedLatencySeconds: 120,
        gatewayKey: "fal/ltx-2-i2v",
        gatewayModelApiId: "ltx-2-19b/image-to-video",
        // FAL bills $0.0018 per megapixel of generated video. At 1280×720 / 24 fps that's
        // ~$0.04/sec (1280·720·24·$0.0018 / 1e6). 1080p output costs ~2.25× more.
        gatewayPricingSkus: { "per-video-second": "0.04" },
        gatewaySupportedResolutions: ["720p"],
        gatewaySupportedSizes: ["1280x720", "720x1280", "1024x1024"],
        id: "fal-ai/ltx-2-19b/image-to-video",
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/ltx-2-19b/image-to-video",
        name: "LTX-2",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },

    // ── FAL — Wan 2.2 a14b (image-to-video, open-weight) ──────────
    // PAYMENT_BLOCKED: open-weight model without content filters; gateway-only.
    // Marketing placeholder lives at `ext/wan-2-2`.
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        costPerSecondMicrodollars: 80_000,
        enabled: false,
        filterCapabilities: ["image_to_video"],
        gatewayAllowedPassthrough: [],
        gatewayCreated: 1_733_500_000,
        gatewayDescription: "Alibaba Wan 2.2 a14b — open-weight image-to-video with high visual quality and motion diversity.",
        gatewayEstimatedLatencySeconds: 90,
        gatewayKey: "fal/wan-2-2-i2v",
        gatewayModelApiId: "wan/v2.2-a14b/image-to-video",
        gatewayPricingSkus: { "per-video-second": "0.08" },
        gatewaySupportedResolutions: ["720p"],
        gatewaySupportedSizes: ["1280x720", "720x1280"],
        id: "fal-ai/wan/v2.2-a14b/image-to-video",
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/wan/v2.2-a14b/image-to-video",
        name: "Wan 2.2",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },

    // ── FAL — Image transformation (internal, not listed) ─────────
    // Image-to-Image
    {
        avgLatencyMs: 4000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["img2img"],
        id: "fal-ai/flux-dev-img2img",
        mode: "image",
        modelApiId: "fal-ai/flux/dev/image-to-image",
        provider: "fal",
        supportsImg2Img: true,
        supportsNegativePrompt: true,
    },
    {
        avgLatencyMs: 6000,
        characterRefModes: ["face", "style", "composition"],
        enabled: true,
        filterCapabilities: ["img2img", "character_ref", "style_ref"],
        id: "fal-ai/flux-pro-redux",
        isPremium: true,
        maxReferenceImages: 4,
        mode: "image",
        modelApiId: "fal-ai/flux-pro/v1.1/redux",
        provider: "fal",
        styleRefStrengthRange: [0.1, 1],
        supportsCharacterRef: true,
        supportsImg2Img: true,
        supportsNegativePrompt: true,
        supportsStyleRef: true,
        supportsStyleWeight: true,
    },
    {
        avgLatencyMs: 2000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["img2img"],
        id: "fal-ai/sdxl-img2img",
        mode: "image",
        modelApiId: "fal-ai/fast-sdxl/image-to-image",
        provider: "fal",
        supportsImg2Img: true,
        supportsNegativePrompt: true,
    },
    // Upscale
    {
        avgLatencyMs: 8000,
        enabled: true,
        filterCapabilities: ["upscale"],
        id: "fal-ai/creative-upscaler",
        mode: "image",
        modelApiId: "fal-ai/creative-upscaler",
        provider: "fal",
        supportsFaceEnhance: true,
        supportsUpscale: true,
        upscaleFactors: [2, 4],
    },
    {
        avgLatencyMs: 6000,
        enabled: true,
        filterCapabilities: ["upscale"],
        id: "fal-ai/clarity-upscaler",
        mode: "image",
        modelApiId: "fal-ai/clarity-upscaler",
        provider: "fal",
        supportsFaceEnhance: true,
        supportsUpscale: true,
        upscaleFactors: [2, 4],
    },
    {
        avgLatencyMs: 3000,
        enabled: true,
        filterCapabilities: ["upscale"],
        id: "fal-ai/real-esrgan",
        mode: "image",
        modelApiId: "fal-ai/esrgan",
        provider: "fal",
        supportsFaceEnhance: true,
        supportsUpscale: true,
        upscaleFactors: [2, 4],
    },
    // Inpaint
    {
        avgLatencyMs: 5000,
        enabled: true,
        filterCapabilities: ["inpaint"],
        id: "fal-ai/flux-pro-fill",
        isPremium: true,
        mode: "image",
        modelApiId: "fal-ai/flux-pro/v1/fill",
        provider: "fal",
        supportsInpaint: true,
        supportsNegativePrompt: true,
    },
    {
        avgLatencyMs: 4000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["inpaint"],
        id: "fal-ai/flux-dev-inpaint",
        mode: "image",
        modelApiId: "fal-ai/flux/dev/inpainting",
        provider: "fal",
        supportsInpaint: true,
        supportsNegativePrompt: true,
    },
    {
        avgLatencyMs: 2000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["inpaint"],
        id: "fal-ai/sdxl-inpaint",
        mode: "image",
        modelApiId: "fal-ai/fast-sdxl/inpainting",
        provider: "fal",
        supportsInpaint: true,
        supportsNegativePrompt: true,
    },
    // Character reference
    {
        avgLatencyMs: 4000,
        characterRefModes: ["face"],
        enabled: true,
        filterCapabilities: ["character_ref"],
        id: "fal-ai/ip-adapter-face",
        maxReferenceImages: 1,
        mode: "image",
        modelApiId: "fal-ai/ip-adapter-face-id",
        provider: "fal",
        supportsCharacterRef: true,
        supportsNegativePrompt: true,
    },
    {
        avgLatencyMs: 5000,
        characterRefModes: ["face"],
        enabled: true,
        filterCapabilities: ["character_ref"],
        id: "fal-ai/pulid",
        maxReferenceImages: 1,
        mode: "image",
        modelApiId: "fal-ai/pulid",
        provider: "fal",
        supportsCharacterRef: true,
        supportsNegativePrompt: true,
    },
    // Style reference
    {
        avgLatencyMs: 6000,
        enabled: true,
        filterCapabilities: ["style_ref"],
        id: "fal-ai/flux-redux-style",
        isPremium: true,
        maxReferenceImages: 4,
        mode: "image",
        modelApiId: "fal-ai/flux-pro/v1.1/redux",
        provider: "fal",
        styleRefStrengthRange: [0.1, 1],
        supportsNegativePrompt: true,
        supportsStyleRef: true,
        supportsStyleWeight: true,
    },
    {
        avgLatencyMs: 3000,
        enabled: true,
        filterCapabilities: ["style_ref"],
        id: "fal-ai/style-transfer",
        maxReferenceImages: 1,
        mode: "image",
        modelApiId: "fal-ai/style-transfer",
        provider: "fal",
        styleRefStrengthRange: [0, 1],
        supportsNegativePrompt: false,
        supportsStyleRef: true,
        supportsStyleWeight: true,
    },
    {
        avgLatencyMs: 4000,
        enabled: true,
        filterCapabilities: ["style_ref"],
        id: "fal-ai/ip-adapter-style",
        maxReferenceImages: 2,
        mode: "image",
        modelApiId: "fal-ai/ip-adapter",
        provider: "fal",
        styleRefStrengthRange: [0, 1],
        supportsNegativePrompt: true,
        supportsStyleRef: true,
        supportsStyleWeight: true,
    },
    // Outpaint
    {
        avgLatencyMs: 6000,
        enabled: true,
        filterCapabilities: ["outpaint"],
        id: "fal-ai/flux-outpaint",
        isPremium: true,
        mode: "image",
        modelApiId: "fal-ai/flux-pro/v1/outpaint",
        provider: "fal",
        supportsNegativePrompt: true,
        supportsOutpaint: true,
    },
    {
        avgLatencyMs: 3000,
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["outpaint"],
        id: "fal-ai/sdxl-outpaint",
        mode: "image",
        modelApiId: "fal-ai/fast-sdxl/inpainting",
        provider: "fal",
        supportsNegativePrompt: true,
        supportsOutpaint: true,
    },
    // Background removal
    {
        avgLatencyMs: 2000,
        enabled: true,
        filterCapabilities: ["background_removal"],
        id: "fal-ai/birefnet",
        mode: "image",
        modelApiId: "fal-ai/birefnet",
        provider: "fal",
        supportsBackgroundRemoval: true,
    },
    {
        avgLatencyMs: 1500,
        enabled: true,
        filterCapabilities: ["background_removal"],
        id: "fal-ai/remove-background",
        mode: "image",
        modelApiId: "fal-ai/imageutils/rembg",
        provider: "fal",
        supportsBackgroundRemoval: true,
    },
    {
        avgLatencyMs: 2500,
        enabled: true,
        filterCapabilities: ["background_removal"],
        id: "fal-ai/bria-rmbg",
        isPremium: true,
        mode: "image",
        modelApiId: "fal-ai/bria/background/remove",
        provider: "fal",
        supportsBackgroundRemoval: true,
    },
    // Object removal
    {
        avgLatencyMs: 3000,
        enabled: true,
        filterCapabilities: ["object_removal"],
        id: "fal-ai/lama",
        mode: "image",
        modelApiId: "fal-ai/lama",
        provider: "fal",
        supportsObjectRemoval: true,
    },
    {
        avgLatencyMs: 4000,
        enabled: true,
        filterCapabilities: ["object_removal", "inpaint"],
        id: "fal-ai/inpaint-object",
        mode: "image",
        modelApiId: "fal-ai/flux/dev/inpainting",
        provider: "fal",
        supportsInpaint: true,
        supportsNegativePrompt: true,
        supportsObjectRemoval: true,
    },
    // Image-to-Video
    {
        avgLatencyMs: 120_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/kling-video/v1.5/pro/image-to-video",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/kling-video/v1.5/pro/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/minimax/video-01-live/image-to-video",
        isPremium: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/video-01-live/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 60_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/stable-video",
        maxVideoDuration: 4,
        mode: "video",
        modelApiId: "fal-ai/stable-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 120_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/luma-dream-machine/image-to-video",
        isPremium: true,
        maxVideoDuration: 5,
        mode: "video",
        modelApiId: "fal-ai/luma-dream-machine/image-to-video",
        provider: "fal",
        supportedFps: [24],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 120_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/minimax/hailuo-02/pro/image-to-video",
        isPremium: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-02/pro/image-to-video",
        provider: "fal",
        supportedFps: [24, 25],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 90_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/minimax/hailuo-02/standard/image-to-video",
        isPremium: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-02/standard/image-to-video",
        provider: "fal",
        supportedFps: [24, 25],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 140_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/minimax/hailuo-2.3/pro/image-to-video",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-2.3/pro/image-to-video",
        provider: "fal",
        supportedFps: [24, 25, 30],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 110_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/minimax/hailuo-2.3/standard/image-to-video",
        isPremium: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-2.3/standard/image-to-video",
        provider: "fal",
        supportedFps: [24, 25, 30],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 70_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/minimax/hailuo-2.3-fast/standard/image-to-video",
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-2.3-fast/standard/image-to-video",
        provider: "fal",
        supportedFps: [24, 25, 30],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 110_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/bytedance/seedance-2.0/image-to-video",
        isPremium: true,
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "bytedance/seedance-2.0/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    {
        avgLatencyMs: 70_000,
        enabled: true,
        filterCapabilities: ["image_to_video"],
        id: "fal-ai/bytedance/seedance-2.0/fast/image-to-video",
        maxVideoDuration: 15,
        mode: "video",
        modelApiId: "bytedance/seedance-2.0/fast/image-to-video",
        provider: "fal",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
    },
    // ControlNet
    {
        avgLatencyMs: 8000,
        controlNetTypes: ["pose", "depth", "canny", "normal", "softedge"],
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["controlnet"],
        id: "fal-ai/controlnet-sdxl",
        mode: "image",
        modelApiId: "fal-ai/controlnet-sdxl",
        provider: "fal",
        supportsControlNet: true,
        supportsNegativePrompt: true,
    },
    {
        avgLatencyMs: 10_000,
        controlNetTypes: ["pose", "depth", "canny"],
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        filterCapabilities: ["controlnet"],
        id: "fal-ai/flux-controlnet",
        isPremium: true,
        mode: "image",
        modelApiId: "fal-ai/flux/dev/controlnet",
        provider: "fal",
        supportsControlNet: true,
        supportsNegativePrompt: true,
    },
    {
        avgLatencyMs: 8000,
        controlNetTypes: ["pose", "depth", "canny", "normal", "softedge"],
        enabled: true,
        filterCapabilities: ["controlnet"],
        id: "fal-ai/controlnet-union",
        mode: "image",
        modelApiId: "fal-ai/sdxl-controlnet-union",
        provider: "fal",
        supportsControlNet: true,
        supportsNegativePrompt: true,
    },
    // Preprocessors
    {
        avgLatencyMs: 2000,
        enabled: true,
        filterCapabilities: ["preprocessor"],
        id: "fal-ai/openpose",
        isPreprocessor: true,
        mode: "image",
        modelApiId: "fal-ai/controlnet-preprocessor/openpose",
        preprocessorType: "pose",
        provider: "fal",
    },
    {
        avgLatencyMs: 2000,
        enabled: true,
        filterCapabilities: ["preprocessor"],
        id: "fal-ai/depth-anything",
        isPreprocessor: true,
        mode: "image",
        modelApiId: "fal-ai/depth-anything",
        preprocessorType: "depth",
        provider: "fal",
    },
    {
        avgLatencyMs: 2000,
        enabled: true,
        filterCapabilities: ["preprocessor"],
        id: "fal-ai/midas-depth",
        isPreprocessor: true,
        mode: "image",
        modelApiId: "fal-ai/controlnet-preprocessor/midas",
        preprocessorType: "depth",
        provider: "fal",
    },
    {
        avgLatencyMs: 1000,
        enabled: true,
        filterCapabilities: ["preprocessor"],
        id: "fal-ai/canny-edge",
        isPreprocessor: true,
        mode: "image",
        modelApiId: "fal-ai/controlnet-preprocessor/canny",
        preprocessorType: "canny",
        provider: "fal",
    },
    {
        avgLatencyMs: 2000,
        enabled: true,
        filterCapabilities: ["preprocessor"],
        id: "fal-ai/normal-bae",
        isPreprocessor: true,
        mode: "image",
        modelApiId: "fal-ai/controlnet-preprocessor/normal-bae",
        preprocessorType: "normal",
        provider: "fal",
    },
    {
        avgLatencyMs: 1500,
        enabled: true,
        filterCapabilities: ["preprocessor"],
        id: "fal-ai/hed-softedge",
        isPreprocessor: true,
        mode: "image",
        modelApiId: "fal-ai/controlnet-preprocessor/hed",
        preprocessorType: "softedge",
        provider: "fal",
    },

    // ── FAL — Transcription (speech-to-text) ──────────────────────
    {
        enabled: true,
        id: "fal-ai/whisper",
        mode: "speech-to-text",
        modelApiId: "whisper",
        name: "Whisper",
        provider: "fal",
    },
    {
        enabled: true,
        id: "fal-ai/wizper",
        mode: "speech-to-text",
        modelApiId: "wizper",
        name: "Wizper",
        provider: "fal",
    },

    // ── FAL — Speech (text-to-speech) ─────────────────────────────
    {
        costPerThousandCharsMicrodollars: 100_000, // $0.10 / 1,000 characters (fal.ai pricing, verified 2026-09-26)
        enabled: true,
        id: "fal-ai/minimax/speech-02-hd",
        mode: "text-to-speech",
        modelApiId: "fal-ai/minimax/speech-02-hd",
        name: "MiniMax Speech 02 HD",
        provider: "fal",
        ttsDefaultVoice: "Wise_Woman",
        ttsVoices: MINIMAX_SPEECH_VOICES,
    },
    {
        costPerThousandCharsMicrodollars: 60_000, // $0.06 / 1,000 characters (fal.ai pricing, verified 2026-09-26)
        enabled: true,
        id: "fal-ai/minimax/speech-02-turbo",
        mode: "text-to-speech",
        modelApiId: "fal-ai/minimax/speech-02-turbo",
        name: "MiniMax Speech 02 Turbo",
        provider: "fal",
        ttsDefaultVoice: "Wise_Woman",
        ttsVoices: MINIMAX_SPEECH_VOICES,
    },
    {
        enabled: true,
        id: "fal-ai/minimax/voice-clone",
        mode: "text-to-speech",
        modelApiId: "fal-ai/minimax/voice-clone",
        name: "MiniMax Voice Clone",
        provider: "fal",
    },
    {
        enabled: true,
        id: "fal-ai/minimax/voice-design",
        mode: "text-to-speech",
        modelApiId: "fal-ai/minimax/voice-design",
        name: "MiniMax Voice Design",
        provider: "fal",
    },
    {
        enabled: true,
        id: "fal-ai/dia-tts",
        mode: "text-to-speech",
        modelApiId: "fal-ai/dia-tts",
        name: "Dia TTS",
        provider: "fal",
    },
    {
        enabled: true,
        id: "fal-ai/dia-tts/voice-clone",
        mode: "text-to-speech",
        modelApiId: "fal-ai/dia-tts/voice-clone",
        name: "Dia TTS Voice Clone",
        provider: "fal",
    },
    {
        enabled: true,
        id: "fal-ai/chatterboxhd",
        mode: "text-to-speech",
        modelApiId: "resemble-ai/chatterboxhd/text-to-speech",
        name: "ChatterboxHD",
        provider: "fal",
    },

    // ── FAL — Music generation ────────────────────────────────────
    // Music endpoints are called via raw HTTP from the gateway's music-factory
    // (no AI SDK primitive exists for music). `gatewayModelApiId` is the FAL
    // endpoint slug used as the URL path. Pricing notes for each entry are
    // sourced from fal.ai/models pages (verified 2026-05-14).
    {
        costPerMusicGenerationMicrodollars: 200_000, // $0.20 / generation (flat)
        desc: "Stability AI's Stable Audio 2.5 — high-quality text-to-music, up to ~190s.",
        displayProvider: "Stability AI",
        enabled: true,
        filterCapabilities: ["music_generation"],
        gatewayAllowedPassthrough: ["seconds_total", "seed", "steps"],
        gatewayCreated: 1_715_817_600,
        gatewayDescription: "Stable Audio 2.5 — Stability AI text-to-music, up to ~190s WAV.",
        gatewayEstimatedLatencySeconds: 20,
        gatewayKey: "fal/stable-audio-25",
        gatewayModelApiId: "fal-ai/stable-audio-25/text-to-audio",
        id: "fal-ai/stable-audio-25",
        listed: true,
        maxMusicDurationSeconds: 190,
        mode: "music",
        modelApiId: "fal-ai/stable-audio-25/text-to-audio",
        name: "Stable Audio 2.5",
        provider: "fal",
        slug: "stable-audio-25",
        supportedAudioFormats: ["wav"],
        supportedSampleRates: [44_100],
        tier: "frontier",
    },
    {
        // MusicGen is billed per compute-second on FAL with no flat price;
        // ~$0.05/generation for a typical 8s default clip on stereo-medium.
        // Refine once we have production usage data.
        costPerMusicGenerationMicrodollars: 50_000,
        desc: "Meta's MusicGen text-to-music — medium / large / melody variants via passthrough.",
        displayProvider: "Meta",
        enabled: true,
        filterCapabilities: ["music_generation"],
        gatewayAllowedPassthrough: ["duration", "model", "top_k", "top_p", "temperature", "classifier_free_guidance"],
        gatewayCreated: 1_715_817_600,
        gatewayDescription: "Meta MusicGen — pick variant via provider.options.fal.parameters.model.",
        gatewayEstimatedLatencySeconds: 15,
        gatewayKey: "fal/musicgen",
        gatewayModelApiId: "fal-ai/musicgen",
        id: "fal-ai/musicgen",
        listed: true,
        maxMusicDurationSeconds: 60,
        mode: "music",
        modelApiId: "fal-ai/musicgen",
        name: "MusicGen (Meta)",
        provider: "fal",
        slug: "musicgen",
        supportedAudioFormats: ["wav"],
        supportedSampleRates: [32_000],
        tier: "high-quality",
    },
    {
        costPerMusicGenerationMicrodollars: 100_000, // $0.10 / 30s clip (flat)
        desc: "Google Lyria 2 — 30s text-to-music clips at 48kHz with negative-prompt support.",
        displayProvider: "Google",
        enabled: true,
        filterCapabilities: ["music_generation"],
        gatewayAllowedPassthrough: ["negative_prompt", "seed"],
        gatewayCreated: 1_730_000_000,
        gatewayDescription: "Google Lyria 2 — fixed 30s WAV at 48kHz, supports negative prompts.",
        gatewayEstimatedLatencySeconds: 10,
        gatewayKey: "fal/lyria-2",
        gatewayModelApiId: "fal-ai/lyria2",
        id: "fal-ai/lyria2",
        listed: true,
        maxMusicDurationSeconds: 30,
        mode: "music",
        modelApiId: "fal-ai/lyria2",
        name: "Lyria 2",
        provider: "fal",
        slug: "lyria-2",
        supportedAudioFormats: ["wav"],
        supportedSampleRates: [48_000],
        supportsNegativePrompt: true,
        tier: "high-quality",
    },
    {
        // ~$0.02 / output minute; a typical 60s clip is ~$0.02. Treat the
        // per-generation rate as the worst-case 60s clip; longer clips are
        // refined by downstream usage reporting.
        costPerMusicGenerationMicrodollars: 20_000,
        desc: "Cassette AI text-to-music — up to 3-minute clips at 44.1kHz stereo.",
        displayProvider: "Cassette AI",
        enabled: true,
        filterCapabilities: ["music_generation"],
        gatewayAllowedPassthrough: ["duration"],
        gatewayCreated: 1_730_000_000,
        gatewayDescription: "Cassette AI — long-form text-to-music up to ~180s @ 44.1kHz stereo.",
        gatewayEstimatedLatencySeconds: 25,
        gatewayKey: "fal/cassette-ai",
        gatewayModelApiId: "fal-ai/cassetteai/music-generator",
        id: "fal-ai/cassetteai-music-generator",
        listed: true,
        maxMusicDurationSeconds: 180,
        mode: "music",
        modelApiId: "fal-ai/cassetteai/music-generator",
        name: "Cassette AI",
        provider: "fal",
        slug: "cassette-ai-music",
        supportedAudioFormats: ["wav"],
        supportedSampleRates: [44_100],
        tier: "medium",
    },

    // ── xAI — Image models ────────────────────────────────────────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        desc: "xAI's image generation model",
        displayProvider: "xAI",
        enabled: true,
        featureFlag: "xai-image-models",
        filterCapabilities: ["image_generation"],
        id: "xai/grok-2-image",
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "grok-2-image",
        name: "Grok 2 Image",
        provider: "xai",
        slug: "grok-2-image",
        tier: "high-quality",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        desc: "xAI's Aurora-based image generation model",
        displayProvider: "xAI",
        enabled: true,
        featureFlag: "xai-image-models",
        filterCapabilities: ["image_generation"],
        id: "xai/grok-imagine-image",
        isNew: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "grok-imagine-image",
        name: "Grok Imagine",
        provider: "xai",
        slug: "grok-imagine-image",
        tier: "frontier",
    },

    // ── Google — Image models (Imagen via @ai-sdk/google) ───────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
        avgLatencyMs: 5000,
        desc: "Google's current generation image model",
        displayProvider: "Google",
        enabled: true,
        featureFlag: "google-image-models",
        filterCapabilities: ["image_generation"],
        id: "google/imagen-4",
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "imagen-4.0-generate-001",
        name: "Imagen 4",
        provider: "google",
        slug: "imagen-4",
        supportsNegativePrompt: false,
        tier: "high-quality",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
        avgLatencyMs: 8000,
        desc: "Google's highest quality image model",
        displayProvider: "Google",
        enabled: true,
        featureFlag: "google-image-models",
        filterCapabilities: ["image_generation"],
        id: "google/imagen-4-ultra",
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "imagen-4.0-ultra-generate-001",
        name: "Imagen 4 Ultra",
        provider: "google",
        slug: "imagen-4-ultra",
        supportsNegativePrompt: false,
        tier: "frontier",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"],
        avgLatencyMs: 2000,
        desc: "Google's fastest image model",
        displayProvider: "Google",
        enabled: true,
        featureFlag: "google-image-models",
        filterCapabilities: ["image_generation"],
        id: "google/imagen-4-fast",
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "imagen-4.0-fast-generate-001",
        name: "Imagen 4 Fast",
        provider: "google",
        slug: "imagen-4-fast",
        supportsNegativePrompt: false,
        tier: "fast",
    },

    // ── Luma — Image models ─────────────────────────────────────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        desc: "Luma's Dream Machine image generation model",
        displayProvider: "Luma",
        enabled: true,
        featureFlag: "luma-models",
        filterCapabilities: ["image_generation"],
        id: "luma/photon-1",
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "photon-1",
        name: "Luma Photon 1",
        provider: "luma",
        slug: "luma-photon-1",
        tier: "high-quality",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 2000,
        desc: "Luma's fast image generation model",
        displayProvider: "Luma",
        enabled: true,
        featureFlag: "luma-models",
        filterCapabilities: ["image_generation"],
        id: "luma/photon-flash-1",
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "photon-flash-1",
        name: "Luma Photon Flash 1",
        provider: "luma",
        slug: "luma-photon-flash-1",
        tier: "fast",
    },

    // ── Replicate — Image models ────────────────────────────────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "21:9"],
        avgLatencyMs: 5000,
        desc: "BFL's highest quality model via Replicate",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "replicate-models",
        filterCapabilities: ["image_generation"],
        id: "replicate/flux-1.1-pro-ultra",
        isPremium: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "black-forest-labs/flux-1.1-pro-ultra",
        name: "Flux 1.1 Pro Ultra (Replicate)",
        provider: "replicate",
        slug: "replicate-flux-1-1-pro-ultra",
        tier: "frontier",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        desc: "BFL's latest generation model via Replicate",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "replicate-models",
        filterCapabilities: ["image_generation"],
        id: "replicate/flux-2-pro",
        isPremium: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "black-forest-labs/flux-2-pro",
        name: "Flux 2 Pro (Replicate)",
        provider: "replicate",
        slug: "replicate-flux-2-pro",
        tier: "frontier",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
        avgLatencyMs: 5000,
        desc: "SOTA with vector art and typography via Replicate",
        displayProvider: "Recraft",
        enabled: true,
        featureFlag: "replicate-models",
        filterCapabilities: ["image_generation"],
        id: "replicate/recraft-v3",
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "recraft-ai/recraft-v3",
        name: "Recraft V3 (Replicate)",
        provider: "replicate",
        slug: "replicate-recraft-v3",
        tier: "high-quality",
    },

    // ── Replicate — Video models ────────────────────────────────
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        desc: "MiniMax video generation model via Replicate",
        displayProvider: "MiniMax",
        enabled: true,
        featureFlag: "replicate-models",
        filterCapabilities: ["text_to_video"],
        id: "replicate/minimax-video-01",
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "minimax/video-01",
        name: "MiniMax Video 01 (Replicate)",
        provider: "replicate",
        slug: "replicate-minimax-video-01",
        supportedFps: [24],
        supportsTextToVideo: true,
        tier: "high-quality",
    },

    // ── Fireworks — Image models ────────────────────────────────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
        avgLatencyMs: 3000,
        desc: "FLUX.1 Dev model via Fireworks",
        displayProvider: "Black Forest Labs",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        featureFlag: "fireworks-models",
        filterCapabilities: ["image_generation"],
        id: "fireworks/flux-1-dev",
        maxResolution: "1024x1024",
        mode: "image",
        modelApiId: "accounts/fireworks/models/flux-1-dev-fp8",
        name: "Flux 1 Dev (Fireworks)",
        provider: "fireworks",
        slug: "fireworks-flux-1-dev",
        tier: "medium",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
        avgLatencyMs: 3000,
        desc: "FLUX Kontext Pro for image editing via Fireworks",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "fireworks-models",
        filterCapabilities: ["image_generation"],
        id: "fireworks/flux-kontext-pro",
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "accounts/fireworks/models/flux-kontext-pro",
        name: "Flux Kontext Pro (Fireworks)",
        provider: "fireworks",
        slug: "fireworks-flux-kontext-pro",
        tier: "high-quality",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4"],
        avgLatencyMs: 5000,
        desc: "FLUX Kontext Max for highest quality editing via Fireworks",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "fireworks-models",
        filterCapabilities: ["image_generation"],
        id: "fireworks/flux-kontext-max",
        isPremium: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "accounts/fireworks/models/flux-kontext-max",
        name: "Flux Kontext Max (Fireworks)",
        provider: "fireworks",
        slug: "fireworks-flux-kontext-max",
        tier: "frontier",
    },

    // ── Black Forest Labs — Image models (direct BFL API) ───────
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2", "2:1", "1:2", "21:9"],
        avgLatencyMs: 5000,
        costPerImageMicrodollars: 60_000,
        desc: "BFL's highest quality FLUX model via direct API",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "bfl-models",
        filterCapabilities: ["image_generation"],
        gatewayKey: "bfl/flux-pro-1.1-ultra",
        id: "bfl/flux-pro-1.1-ultra",
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "flux-pro-1.1-ultra",
        name: "Flux Pro 1.1 Ultra (BFL)",
        provider: "bfl",
        slug: "bfl-flux-pro-1-1-ultra",
        tier: "frontier",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 3000,
        costPerImageMicrodollars: 40_000,
        desc: "BFL's professional FLUX model via direct API",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "bfl-models",
        filterCapabilities: ["image_generation"],
        gatewayKey: "bfl/flux-pro-1.1",
        id: "bfl/flux-pro-1.1",
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "flux-pro-1.1",
        name: "Flux Pro 1.1 (BFL)",
        provider: "bfl",
        slug: "bfl-flux-pro-1-1",
        tier: "high-quality",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 3000,
        costPerImageMicrodollars: 40_000,
        desc: "BFL's frontier model for image editing",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "bfl-models",
        filterCapabilities: ["image_generation"],
        gatewayKey: "bfl/flux-kontext-pro",
        id: "bfl/flux-kontext-pro",
        isNew: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "flux-kontext-pro",
        name: "Flux Kontext Pro (BFL)",
        provider: "bfl",
        slug: "bfl-flux-kontext-pro",
        tier: "frontier",
    },
    {
        aspectRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "2:3", "3:2"],
        avgLatencyMs: 5000,
        costPerImageMicrodollars: 80_000,
        desc: "BFL's maximum quality FLUX Kontext model",
        displayProvider: "Black Forest Labs",
        enabled: true,
        featureFlag: "bfl-models",
        filterCapabilities: ["image_generation"],
        gatewayKey: "bfl/flux-kontext-max",
        id: "bfl/flux-kontext-max",
        isNew: true,
        isPremium: true,
        listed: true,
        maxResolution: "2048x2048",
        mode: "image",
        modelApiId: "flux-kontext-max",
        name: "Flux Kontext Max (BFL)",
        provider: "bfl",
        slug: "bfl-flux-kontext-max",
        tier: "frontier",
    },

    // ── Kling AI — Video models (direct Kling API via @ai-sdk/klingai) ──
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        desc: "Latest Kling text-to-video model via direct API",
        displayProvider: "Kling",
        enabled: true,
        featureFlag: "klingai-models",
        filterCapabilities: ["text_to_video"],
        id: "klingai/kling-v3.0-t2v",
        isNew: true,
        isPremium: true,
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "kling-v3.0-t2v",
        name: "Kling 3.0 T2V (Direct)",
        provider: "klingai",
        slug: "klingai-kling-v3-t2v",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        desc: "Latest Kling image-to-video model via direct API",
        displayProvider: "Kling",
        enabled: true,
        featureFlag: "klingai-models",
        filterCapabilities: ["image_to_video"],
        id: "klingai/kling-v3.0-i2v",
        isNew: true,
        isPremium: true,
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "kling-v3.0-i2v",
        name: "Kling 3.0 I2V (Direct)",
        provider: "klingai",
        slug: "klingai-kling-v3-i2v",
        supportedFps: [24, 30],
        supportsImageToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        desc: "Kling 2.6 text-to-video with native audio via direct API",
        displayProvider: "Kling",
        enabled: true,
        featureFlag: "klingai-models",
        filterCapabilities: ["text_to_video"],
        id: "klingai/kling-v2.6-t2v",
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "kling-v2.6-t2v",
        name: "Kling 2.6 T2V (Direct)",
        provider: "klingai",
        slug: "klingai-kling-v2-6-t2v",
        supportedFps: [24, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },

    // ── External — Text models (listed-only, no API integration) ──
    {
        desc: "Xiaomi's fast Mimo V2 Flash model via OpenRouter (thinking disabled)",
        displayProvider: "Xiaomi",
        filterCapabilities: ["reasoning"],
        id: "ext/mimo-v2-flash",
        isNew: true,
        listed: true,
        modelApiId: "",
        name: "Mimo V2 Flash",
        provider: "external",
        slug: "mimo-v2-flash",
        tier: "fast",
    },
    {
        desc: "Amazon's latest and smallest LLM",
        displayProvider: "Amazon",
        id: "ext/nova-2-lite",
        isNew: true,
        listed: true,
        modelApiId: "",
        name: "Nova 2 Lite",
        provider: "external",
        slug: "nova-2-lite",
        tier: "budget",
    },
    {
        desc: "Vercel's v0 1.0 model",
        displayProvider: "Vercel",
        id: "ext/vercel-v0-1-0",
        isNew: true,
        listed: true,
        modelApiId: "",
        name: "Vercel v0 1.0",
        provider: "external",
        slug: "vercel-v0-1-0",
        supportsImages: true,
        tier: "high-quality",
    },
    {
        desc: "Vercel's v0 1.5 model",
        displayProvider: "Vercel",
        id: "ext/vercel-v0-1-5",
        isNew: true,
        listed: true,
        modelApiId: "",
        name: "Vercel v0 1.5",
        provider: "external",
        slug: "vercel-v0-1-5",
        supportsImages: true,
        tier: "high-quality",
    },

    // ── External — Image models (listed-only, no API integration) ─
    {
        costPerImageMicrodollars: 40_000,
        desc: "Original ChatGPT image model",
        displayProvider: "OpenAI",
        featureFlag: "openai-models",
        gatewayKey: "gpt-image-1",
        id: "openai/gpt-image-1",
        listed: true,
        mode: "image",
        modelApiId: "gpt-image-1",
        name: "ChatGPT Image",
        provider: "openai",
        slug: "chatgpt-image",
        tier: "high-quality",
    },
    {
        costPerImageMicrodollars: 40_000,
        // Gateway-only; picker uses gpt-image-1 / gpt-image-1.5 for OpenAI image
        enabled: false,
        gatewayKey: "dall-e-3",
        id: "openai/dall-e-3",
        mode: "image",
        modelApiId: "dall-e-3",
        provider: "openai",
    },
    {
        costPerImageMicrodollars: 20_000,
        enabled: false,
        gatewayKey: "dall-e-2",
        id: "openai/dall-e-2",
        mode: "image",
        modelApiId: "dall-e-2",
        provider: "openai",
    },
    {
        desc: "Very intelligent model. Best for logos",
        displayProvider: "OpenAI",
        featureFlag: "openai-models",
        id: "openai/gpt-image-1-5",
        listed: true,
        mode: "image",
        modelApiId: "gpt-image-1.5",
        name: "ChatGPT 1.5",
        provider: "openai",
        slug: "chatgpt-1-5",
        tier: "frontier",
    },
    {
        desc: "FLUX.2 dev with enhanced realism and native editing",
        displayProvider: "Black Forest Labs",
        id: "ext/flux-2",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux 2",
        provider: "external",
        slug: "flux-2",
        tier: "frontier",
    },
    {
        desc: "Medium quality model for rendering text",
        displayProvider: "Black Forest Labs",
        id: "ext/flux-2-flex",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux 2 Flex",
        provider: "external",
        slug: "flux-2-flex",
        tier: "medium",
    },
    {
        desc: "Fast and cheap next-gen model",
        displayProvider: "Black Forest Labs",
        id: "ext/flux-2-klein",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux 2 Klein",
        provider: "external",
        slug: "flux-2-klein",
        tier: "fast",
    },
    {
        desc: "Frontier model by Black Forest Labs",
        displayProvider: "Black Forest Labs",
        id: "ext/flux-2-max",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux 2 Max",
        provider: "external",
        slug: "flux-2-max",
        tier: "frontier",
    },
    {
        desc: "Frontier model designed for image editing, optimized for Krea",
        displayProvider: "Black Forest Labs",
        id: "ext/flux-kontext",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux Kontext",
        provider: "external",
        slug: "flux-kontext",
        tier: "frontier",
    },
    {
        desc: "Frontier model designed for image editing",
        displayProvider: "Black Forest Labs",
        id: "ext/flux-kontext-pro",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux Kontext Pro",
        provider: "external",
        slug: "flux-kontext-pro",
        tier: "frontier",
    },
    {
        desc: "Distilled and open sourced version of Krea 1",
        displayProvider: "Krea",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/flux-1-krea",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Flux.1 Krea",
        provider: "external",
        slug: "flux-1-krea",
        tier: "medium",
    },
    {
        desc: "Highly aesthetic, general-purpose model",
        displayProvider: "Ideogram",
        id: "ext/ideogram-3-0",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Ideogram 3.0",
        provider: "external",
        slug: "ideogram-3-0",
        tier: "high-quality",
    },
    {
        desc: "Google's previous generation image model",
        displayProvider: "Google",
        id: "ext/imagen-3",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Imagen 3",
        provider: "external",
        slug: "imagen-3",
        tier: "high-quality",
    },
    {
        desc: "Frontier model for complex image references",
        displayProvider: "Kling",
        id: "ext/kling-o1-image",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Kling O1",
        provider: "external",
        slug: "kling-o1-image",
        tier: "frontier",
    },
    {
        desc: "Semi-realistic model with good prompt adherence",
        displayProvider: "Qwen",
        id: "ext/qwen-image",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Qwen",
        provider: "external",
        slug: "qwen",
        tier: "medium",
    },
    {
        desc: "Open-source model competitive with top closed image models",
        displayProvider: "Qwen",
        id: "ext/qwen-image-2512",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Qwen-Image-2512",
        provider: "external",
        slug: "qwen-image-2512",
        tier: "high-quality",
    },
    {
        desc: "Cinematic image model with references",
        displayProvider: "Runway",
        id: "ext/runway-gen-4-image",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Runway Gen-4",
        provider: "external",
        slug: "runway-gen-4-image",
        tier: "high-quality",
    },
    {
        desc: "New high quality model for photorealism and text rendering",
        displayProvider: "ByteDance",
        id: "ext/seedream-4",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Seedream 4",
        provider: "external",
        slug: "seedream-4",
        tier: "frontier",
    },
    {
        desc: "Medium quality model for photorealism",
        displayProvider: "ByteDance",
        id: "ext/seedream-4-5",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Seedream 4.5",
        provider: "external",
        slug: "seedream-4-5",
        tier: "medium",
    },
    {
        desc: "Medium quality model with reasoning and web search",
        displayProvider: "ByteDance",
        id: "ext/seedream-5-lite",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Seedream 5 Lite",
        provider: "external",
        slug: "seedream-5-lite",
        tier: "medium",
    },
    {
        desc: "Slow cinematic model with realistic textures",
        displayProvider: "Wan",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/wan-2-2-image",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Wan 2.2",
        provider: "external",
        slug: "wan-2-2-image",
        tier: "high-quality",
    },
    {
        desc: "Fastest model. Realistic, low diversity",
        displayProvider: "Wan",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/z-image",
        listed: true,
        mode: "image",
        modelApiId: "",
        name: "Z Image",
        provider: "external",
        slug: "z-image",
        tier: "fast",
    },

    // ── External — Video models (listed-only, no API integration) ─
    {
        desc: "Fast, high-quality video generation by xAI",
        displayProvider: "xAI",
        id: "ext/grok-imagine",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Grok Imagine",
        provider: "external",
        slug: "grok-imagine",
        tier: "high-quality",
    },
    {
        desc: "High-quality model with camera control",
        displayProvider: "Hailuo",
        id: "ext/hailuo",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Hailuo",
        provider: "external",
        slug: "hailuo",
        tier: "high-quality",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 120_000,
        desc: "MiniMax Hailuo 02 frontier tier — dynamic motion, high fidelity",
        displayProvider: "Hailuo",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/minimax/hailuo-02/pro/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-02/pro/text-to-video",
        name: "Hailuo 02 Pro",
        provider: "fal",
        slug: "hailuo-02-pro",
        supportedFps: [24, 25],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 90_000,
        desc: "MiniMax Hailuo 02 standard tier — balanced quality and speed",
        displayProvider: "Hailuo",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/minimax/hailuo-02/standard/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-02/standard/text-to-video",
        name: "Hailuo 02",
        provider: "fal",
        slug: "hailuo-02",
        supportedFps: [24, 25],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 140_000,
        desc: "MiniMax Hailuo 2.3 frontier tier — dynamic motion, latest generation",
        displayProvider: "Hailuo",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/minimax/hailuo-2.3/pro/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-2.3/pro/text-to-video",
        name: "Hailuo 2.3 Pro",
        provider: "fal",
        slug: "hailuo-2-3-pro",
        supportedFps: [24, 25, 30],
        supportsTextToVideo: true,
        tier: "frontier",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 110_000,
        desc: "MiniMax Hailuo 2.3 standard tier — strong motion, balanced cost",
        displayProvider: "Hailuo",
        enabled: true,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/minimax/hailuo-2.3/standard/text-to-video",
        isPremium: true,
        listed: true,
        maxVideoDuration: 10,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-2.3/standard/text-to-video",
        name: "Hailuo 2.3",
        provider: "fal",
        slug: "hailuo-2-3",
        supportedFps: [24, 25, 30],
        supportsTextToVideo: true,
        tier: "high-quality",
    },
    {
        aspectRatios: ["16:9", "9:16", "1:1"],
        avgLatencyMs: 70_000,
        desc: "Cheapest medium-quality Hailuo 2.3 tier — best cost-to-quality ratio",
        displayProvider: "Hailuo",
        // Hidden: fal's model page for this endpoint loads with no model on it, so calls are expected to fail. Re-enable once fal lists it.
        enabled: false,
        filterCapabilities: ["text_to_video"],
        id: "fal-ai/minimax/hailuo-2.3-fast/standard/text-to-video",
        listed: true,
        maxVideoDuration: 6,
        mode: "video",
        modelApiId: "fal-ai/minimax/hailuo-2.3-fast/standard/text-to-video",
        name: "Hailuo 2.3 Fast",
        provider: "fal",
        slug: "hailuo-2-3-fast",
        supportedFps: [24, 25, 30],
        supportsTextToVideo: true,
        tier: "budget",
    },
    {
        desc: "Fast, inexpensive model with live previews",
        displayProvider: "Tencent",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/hunyuan",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Hunyuan",
        provider: "external",
        slug: "hunyuan",
        tier: "fast",
    },
    {
        desc: "Slow model with high control and 10s duration",
        displayProvider: "Kling",
        id: "ext/kling-1-0-pro",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling 1.0 Pro",
        provider: "external",
        slug: "kling-1-0-pro",
        tier: "high-quality",
    },
    {
        desc: "Previous generation high-quality model for complex scenes",
        displayProvider: "Kling",
        id: "ext/kling-1-6",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling 1.6",
        provider: "external",
        slug: "kling-1-6",
        tier: "high-quality",
    },
    {
        desc: "High-quality model with great aesthetics",
        displayProvider: "Kling",
        id: "ext/kling-2-0",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling 2.0",
        provider: "external",
        slug: "kling-2-0",
        tier: "high-quality",
    },
    {
        desc: "Frontier model with 1080p resolution",
        displayProvider: "Kling",
        id: "ext/kling-2-1",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling 2.1",
        provider: "external",
        slug: "kling-2-1",
        tier: "frontier",
    },
    {
        desc: "Next-gen model with improved dynamics and enhanced style adaptation",
        displayProvider: "Kling",
        id: "ext/kling-2-5",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling 2.5",
        provider: "external",
        slug: "kling-2-5",
        tier: "frontier",
    },
    {
        desc: "Frontier model from Kling with native audio",
        displayProvider: "Kling",
        id: "ext/kling-2-6",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling 2.6",
        provider: "external",
        slug: "kling-2-6",
        tier: "frontier",
    },
    {
        desc: "Intelligent video model that thinks before generating",
        displayProvider: "Kling",
        id: "ext/kling-o1",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Kling o1",
        provider: "external",
        slug: "kling-o1",
        tier: "frontier",
    },
    {
        desc: "Open-source audio-video model with native sound, 4K output, and lip sync from Lightricks",
        displayProvider: "Lightricks",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/ltx-2",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "LTX-2",
        provider: "external",
        slug: "ltx-2",
        tier: "high-quality",
    },
    {
        desc: "Cinematic quality with improved motion",
        displayProvider: "Luma",
        id: "ext/ray-3",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Ray 3",
        provider: "external",
        slug: "ray-3",
        tier: "high-quality",
    },
    {
        desc: "Old generation cinematic model with higher consistency",
        displayProvider: "Runway",
        id: "ext/runway-gen-3",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Runway Gen-3",
        provider: "external",
        slug: "runway-gen-3",
        tier: "medium",
    },
    {
        desc: "Medium quality model with a focus on cinematic visuals",
        displayProvider: "Runway",
        id: "ext/runway-gen-4",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Runway Gen-4",
        provider: "external",
        slug: "runway-gen-4",
        tier: "medium",
    },
    {
        desc: "Latest frontier model from Runway with native text-to-video",
        displayProvider: "Runway",
        id: "ext/runway-gen-4-5",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Runway Gen-4.5",
        provider: "external",
        slug: "runway-gen-4-5",
        tier: "frontier",
    },
    {
        desc: "Fast, high-quality model from ByteDance",
        displayProvider: "ByteDance",
        id: "ext/seedance-pro",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Seedance Pro",
        provider: "external",
        slug: "seedance-pro",
        tier: "high-quality",
    },
    {
        desc: "Fast and cheap model. Up to 12 seconds",
        displayProvider: "ByteDance",
        id: "ext/seedance-pro-fast",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Seedance Pro Fast",
        provider: "external",
        slug: "seedance-pro-fast",
        tier: "fast",
    },
    {
        desc: "OpenAI's new powerful video model. Rich world knowledge with very stable structure",
        displayProvider: "OpenAI",
        featureFlag: "openai-models",
        id: "openai/sora-2",
        listed: true,
        mode: "video",
        modelApiId: "sora-2",
        name: "Sora 2",
        provider: "openai",
        slug: "sora-2",
        tier: "frontier",
    },
    {
        desc: "OpenAI's most advanced flagship video generation model",
        displayProvider: "OpenAI",
        featureFlag: "openai-models",
        id: "openai/sora-2-pro",
        listed: true,
        mode: "video",
        modelApiId: "sora-2-pro",
        name: "Sora 2 Pro",
        provider: "openai",
        slug: "sora-2-pro",
        tier: "frontier",
    },
    {
        desc: "High-quality model with reference images support",
        displayProvider: "Vidu",
        id: "ext/vidu-q2",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Vidu Q2",
        provider: "external",
        slug: "vidu-q2",
        tier: "high-quality",
    },
    {
        desc: "New model excelling at anime",
        displayProvider: "Vidu",
        id: "ext/vidu-q3",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Vidu Q3",
        provider: "external",
        slug: "vidu-q3",
        tier: "high-quality",
    },
    {
        desc: "Fastest low-quality model with video Lora support",
        displayProvider: "Wan",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/wan-2-1",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Wan 2.1",
        provider: "external",
        slug: "wan-2-1",
        tier: "fast",
    },
    {
        desc: "Fast, lower-quality model from Alibaba",
        displayProvider: "Wan",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/wan-2-2",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Wan 2.2",
        provider: "external",
        slug: "wan-2-2",
        tier: "fast",
    },
    {
        desc: "Latest medium quality model from Alibaba",
        displayProvider: "Wan",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/wan-2-5",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Wan 2.5",
        provider: "external",
        slug: "wan-2-5",
        tier: "medium",
    },
    {
        desc: "Latest generation model from Alibaba",
        displayProvider: "Wan",
        // PAYMENT_BLOCKED: open-weight model without content filters
        enabled: false,
        id: "ext/wan-2-6",
        listed: true,
        mode: "video",
        modelApiId: "",
        name: "Wan 2.6",
        provider: "external",
        slug: "wan-2-6",
        tier: "medium",
    },
];

/**
 * The registry every consumer reads. `"vision"` is a pure function of `supportsImages`, so it is
 * derived here (and the gateway generator, which reads this export, inherits it) rather than
 * repeated on each entry where it could drift.
 */
export const MODEL_REGISTRY: ModelDefinition[] = REGISTRY_ENTRIES.map((entry) => {
    const capabilities = (entry.filterCapabilities ?? []).filter((capability) => capability !== "vision");

    if (entry.supportsImages === true) {
        capabilities.push("vision");
    }

    return { ...entry, filterCapabilities: capabilities.length > 0 ? capabilities : undefined };
});

/**
 * The most reference media any registry model takes, per kind. Every site that caps a reference
 * list (the backend actions, the gateway request schema, the workflow nodes) reads these, so a
 * new model with a larger cap moves them all at once.
 */
export const REFERENCE_MEDIA_CAPS = {
    audios: Math.max(0, ...MODEL_REGISTRY.map((model) => model.maxReferenceAudios ?? 0)),
    images: Math.max(0, ...MODEL_REGISTRY.map((model) => model.maxReferenceImages ?? 0)),
    videos: Math.max(0, ...MODEL_REGISTRY.map((model) => model.maxReferenceVideos ?? 0)),
} as const;

// ── Public API ────────────────────────────────────────────────────────────────

export type AgentModel = {
    config: AgentConfig;
    id: string;
};

/**
 * A chat model for a provider that runs only behind the LLM gateway, which holds
 * its binding (Workers AI's `AI`). The backend swaps every registry model for a
 * `GatewayLanguageModel` before calling it, so this one only marks the model as
 * a chat model and fails loudly if it is ever called directly.
 */
const gatewayOnlyModel =
    (provider: string) =>
    (modelId: string): LanguageModelV3 => {
        const refuse = (): never => {
            throw new Error(`${provider} model "${modelId}" runs only through the LLM gateway`);
        };

        return { doGenerate: refuse, doStream: refuse, modelId, provider, specificationVersion: "v3", supportedUrls: {} };
    };

/**
 * Build agents object from all provider model definitions.
 * - Text models → `chat`
 * - Image models → `imageModel` (fal, openai, xai, google, luma, replicate, fireworks, bfl)
 * - Video models → `videoModel` (fal, klingai, replicate)
 * - FAL transcription models → `transcriptionModel`
 * - FAL speech models → `speechModel`
 * External (marketing-only) models are skipped.
 *
 * Uses dynamic import() for all provider SDKs so this function can be safely
 * imported by backend modules without loading provider code at module-analysis time.
 */
export const buildAgents = async (): Promise<Record<string, AgentConfig>> => {
    const [
        { createGroq },
        { createXai },
        { createOpenRouter },
        { createRequesty },
        { createFal },
        { createOpenAI },
        { createGoogleGenerativeAI },
        { createLuma },
        { createReplicate },
        { createFireworks },
        { createBlackForestLabs },
        { createKlingAI },
    ] = await Promise.all([
        import("@ai-sdk/groq"),
        import("@ai-sdk/xai"),
        import("@openrouter/ai-sdk-provider"),
        import("@requesty/ai-sdk"),
        import("@ai-sdk/fal"),
        import("@ai-sdk/openai"),
        import("@ai-sdk/google"),
        import("@ai-sdk/luma"),
        import("@ai-sdk/replicate"),
        import("@ai-sdk/fireworks"),
        import("@ai-sdk/black-forest-labs"),
        import("@ai-sdk/klingai"),
    ]);

    const headers: Record<string, string> = {};

    if (process.env.SITE_URL) {
        headers["HTTP-Referer"] = process.env.SITE_URL;
    }

    headers["X-Title"] = "neore";

    // Text model factories (providers that primarily serve chat/language models)
    const textProviderFactories: Record<string, (apiKey?: string) => (id: string) => unknown> = {
        cloudflare: () => gatewayOnlyModel("cloudflare"),
        groq: (k) => createGroq({ apiKey: k ?? process.env.GROQ_API_KEY }),
        openrouter: (k) => createOpenRouter({ apiKey: k ?? process.env.OPENROUTER_API_KEY, headers }),
        requesty: (k) => createRequesty({ apiKey: k ?? process.env.REQUESTY_API_KEY }),
        xai: (k) => createXai({ apiKey: k ?? process.env.XAI_API_KEY }),
    };

    const fal = createFal({ apiKey: process.env.FAL_API_KEY });
    const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const xai = createXai({ apiKey: process.env.XAI_API_KEY });
    const google = createGoogleGenerativeAI({ apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY });
    const luma = createLuma({ apiKey: process.env.LUMA_API_KEY });
    const replicate = createReplicate({ apiToken: process.env.REPLICATE_API_TOKEN });
    const fireworks = createFireworks({ apiKey: process.env.FIREWORKS_API_KEY });
    const bfl = createBlackForestLabs({ apiKey: process.env.BFL_API_KEY });
    const klingai = createKlingAI({ accessKey: process.env.KLINGAI_ACCESS_KEY, secretKey: process.env.KLINGAI_SECRET_KEY });
    const result: Record<string, AgentConfig> = {};

    for (const definition of MODEL_REGISTRY) {
        if (definition.provider === "external") {
            continue; // marketing-only, no API
        }

        // ── FAL: image / video / speech / transcription ─────────────────
        if (definition.provider === "fal") {
            switch (definition.mode) {
                case "music": {
                    // No AI SDK primitive for music — gateway calls FAL via raw HTTP.
                    // Skip agent construction (this entry is gateway-only).
                    break;
                }
                case "speech-to-text": {
                    result[definition.id] = { name: definition.id, transcriptionModel: fal.transcription(definition.modelApiId) };
                    break;
                }
                case "text-to-speech": {
                    result[definition.id] = { name: definition.id, speechModel: fal.speech(definition.modelApiId) };
                    break;
                }
                case "video": {
                    result[definition.id] = { name: definition.id, videoModel: fal.video(definition.modelApiId) };
                    break;
                }
                default: {
                    result[definition.id] = { imageModel: fal.image(definition.modelApiId), name: definition.id };
                }
            }

            continue;
        }

        // ── OpenAI: image models via .image(), video not yet supported ──
        if (definition.provider === "openai") {
            if (definition.mode === "image") {
                result[definition.id] = { imageModel: openai.image(definition.modelApiId), name: definition.id };
            }

            // video mode: skip — @ai-sdk/openai has no .video() method yet
            continue;
        }

        // ── xAI: image models via .image() ──────────────────────────────
        if (definition.provider === "xai" && definition.mode === "image") {
            result[definition.id] = { imageModel: xai.image(definition.modelApiId), name: definition.id };
            continue;
        }

        // ── Google: image models via .image() ───────────────────────────
        if (definition.provider === "google" && definition.mode === "image") {
            result[definition.id] = { imageModel: google.image(definition.modelApiId), name: definition.id };
            continue;
        }

        // ── Luma: image models via .image() ─────────────────────────────
        if (definition.provider === "luma" && definition.mode === "image") {
            result[definition.id] = { imageModel: luma.image(definition.modelApiId), name: definition.id };
            continue;
        }

        // ── Replicate: image/video models via .image()/.video() ─────────
        // `@ai-sdk/replicate` reads its token when a model is CREATED, not when it
        // runs, so without one this loop — every chat's agent build — threw. No
        // token: its models are left out, as an unconfigured provider should be.
        if (definition.provider === "replicate") {
            if (!process.env.REPLICATE_API_TOKEN) {
                continue;
            }

            if (definition.mode === "video") {
                result[definition.id] = { name: definition.id, videoModel: replicate.video(definition.modelApiId) };
            } else if (definition.mode === "image") {
                result[definition.id] = { imageModel: replicate.image(definition.modelApiId), name: definition.id };
            }

            continue;
        }

        // ── Fireworks: image models via .image() ────────────────────────
        if (definition.provider === "fireworks" && definition.mode === "image") {
            result[definition.id] = { imageModel: fireworks.image(definition.modelApiId), name: definition.id };
            continue;
        }

        // ── BFL: image models via .image() ──────────────────────────────
        if (definition.provider === "bfl" && definition.mode === "image") {
            result[definition.id] = { imageModel: bfl.image(definition.modelApiId), name: definition.id };
            continue;
        }

        // ── Kling AI: video models via .video() ────────────────────────
        if (definition.provider === "klingai" && definition.mode === "video") {
            result[definition.id] = { name: definition.id, videoModel: klingai.video(definition.modelApiId) };
            continue;
        }

        // ── Text/chat model factories ───────────────────────────────────
        const factory = textProviderFactories[definition.provider];

        if (!factory) {
            continue;
        }

        const model = factory()(definition.modelApiId) as AgentConfig["chat"];

        if (!model) {
            continue;
        }

        result[definition.id] = {
            chat: model,
            contextOptions: definition.contextOptions,
            instructions: definition.instructions,
            maxRetries: definition.maxRetries,
            maxSteps: definition.maxSteps,
            name: definition.id,
        };
    }

    // A retired id reads the replacement's agent, but stays out of `Object.keys`/`Object.values`, so no listing shows it.
    for (const [retired, replacement] of Object.entries(RETIRED_MODEL_ALIASES)) {
        const agent = result[replacement];

        if (agent !== undefined) {
            Object.defineProperty(result, retired, { enumerable: false, value: agent });
        }
    }

    return result;
};

/**
 * Build a single agent config from a specific model + user API key (BYOK).
 * Accepts either a single API key string or a map of provider → key.
 *
 * Uses dynamic import() for provider SDKs (same reason as buildAgents).
 */
export const buildDynamicAgent = async (modelId: string, apiKey: string | Record<string, string>): Promise<AgentConfig | null> => {
    const canonicalId = resolveRetiredModelId(modelId);
    const definition = MODEL_REGISTRY.find((m) => m.id === canonicalId);

    if (!definition || definition.provider === "external") {
        return null;
    }

    const resolvedKey = typeof apiKey === "string" ? apiKey : (apiKey[definition.provider] ?? undefined);

    if (definition.provider === "fal") {
        const { createFal } = await import("@ai-sdk/fal");
        const fal = createFal({ apiKey: resolvedKey ?? process.env.FAL_API_KEY });

        switch (definition.mode) {
            case "music": {
                // No AI SDK primitive for music — gateway calls FAL via raw HTTP.
                return null;
            }
            case "speech-to-text": {
                return { name: definition.id, transcriptionModel: fal.transcription(definition.modelApiId) };
            }
            case "text-to-speech": {
                return { name: definition.id, speechModel: fal.speech(definition.modelApiId) };
            }
            case "video": {
                return { name: definition.id, videoModel: fal.video(definition.modelApiId) };
            }
            default: {
                return { imageModel: fal.image(definition.modelApiId), name: definition.id };
            }
        }
    }

    if (definition.provider === "openai") {
        const { createOpenAI } = await import("@ai-sdk/openai");
        const openai = createOpenAI({ apiKey: resolvedKey ?? process.env.OPENAI_API_KEY });

        if (definition.mode === "image") {
            return { imageModel: openai.image(definition.modelApiId), name: definition.id };
        }

        // video mode: skip — @ai-sdk/openai has no .video() method yet
        return null;
    }

    // ── xAI: image models via .image() ──────────────────────────────────
    if (definition.provider === "xai" && definition.mode === "image") {
        const { createXai } = await import("@ai-sdk/xai");

        return { imageModel: createXai({ apiKey: resolvedKey ?? process.env.XAI_API_KEY }).image(definition.modelApiId), name: definition.id };
    }

    // ── Google: image models via .image() ───────────────────────────────
    if (definition.provider === "google" && definition.mode === "image") {
        const { createGoogleGenerativeAI } = await import("@ai-sdk/google");

        return {
            imageModel: createGoogleGenerativeAI({ apiKey: resolvedKey ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY }).image(definition.modelApiId),
            name: definition.id,
        };
    }

    // ── Luma: image models via .image() ─────────────────────────────────
    if (definition.provider === "luma" && definition.mode === "image") {
        const { createLuma } = await import("@ai-sdk/luma");

        return { imageModel: createLuma({ apiKey: resolvedKey ?? process.env.LUMA_API_KEY }).image(definition.modelApiId), name: definition.id };
    }

    // ── Replicate: image/video models via .image()/.video() ────────────
    if (definition.provider === "replicate" && (definition.mode === "image" || definition.mode === "video")) {
        const { createReplicate } = await import("@ai-sdk/replicate");
        const rep = createReplicate({ apiToken: resolvedKey ?? process.env.REPLICATE_API_TOKEN });

        if (definition.mode === "video") {
            return { name: definition.id, videoModel: rep.video(definition.modelApiId) };
        }

        return { imageModel: rep.image(definition.modelApiId), name: definition.id };
    }

    // ── Fireworks: image models via .image() ────────────────────────────
    if (definition.provider === "fireworks" && definition.mode === "image") {
        const { createFireworks } = await import("@ai-sdk/fireworks");

        return { imageModel: createFireworks({ apiKey: resolvedKey ?? process.env.FIREWORKS_API_KEY }).image(definition.modelApiId), name: definition.id };
    }

    // ── BFL: image models via .image() ──────────────────────────────────
    if (definition.provider === "bfl" && definition.mode === "image") {
        const { createBlackForestLabs } = await import("@ai-sdk/black-forest-labs");

        return { imageModel: createBlackForestLabs({ apiKey: resolvedKey ?? process.env.BFL_API_KEY }).image(definition.modelApiId), name: definition.id };
    }

    // ── Kling AI: video models via .video() ─────────────────────────────
    // Kling uses accessKey/secretKey (not a single API key). When `apiKey`
    // is a map, look for "klingai_access_key" and "klingai_secret_key".
    if (definition.provider === "klingai" && definition.mode === "video") {
        const { createKlingAI } = await import("@ai-sdk/klingai");
        const keyMap = typeof apiKey === "string" ? undefined : apiKey;

        return {
            name: definition.id,
            videoModel: createKlingAI({
                accessKey: keyMap?.klingai_access_key ?? process.env.KLINGAI_ACCESS_KEY,
                secretKey: keyMap?.klingai_secret_key ?? process.env.KLINGAI_SECRET_KEY,
            }).video(definition.modelApiId),
        };
    }

    // ── Text/chat model factories ───────────────────────────────────────
    const { createGroq } = await import("@ai-sdk/groq");
    const { createXai } = await import("@ai-sdk/xai");
    const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
    const { createRequesty } = await import("@requesty/ai-sdk");

    const headers: Record<string, string> = {};

    if (process.env.SITE_URL) {
        headers["HTTP-Referer"] = process.env.SITE_URL;
    }

    headers["X-Title"] = "neore";

    const textProviderFactories: Record<string, (apiKey?: string) => (id: string) => unknown> = {
        cloudflare: () => gatewayOnlyModel("cloudflare"),
        groq: (k) => createGroq({ apiKey: k ?? process.env.GROQ_API_KEY }),
        openrouter: (k) => createOpenRouter({ apiKey: k ?? process.env.OPENROUTER_API_KEY, headers }),
        requesty: (k) => createRequesty({ apiKey: k ?? process.env.REQUESTY_API_KEY }),
        xai: (k) => createXai({ apiKey: k ?? process.env.XAI_API_KEY }),
    };

    const factory = textProviderFactories[definition.provider];

    if (!factory) {
        return null;
    }

    const model = factory(resolvedKey)(definition.modelApiId) as AgentConfig["chat"];

    if (!model) {
        return null;
    }

    return {
        chat: model,
        contextOptions: definition.contextOptions,
        instructions: definition.instructions,
        maxRetries: definition.maxRetries,
        maxSteps: definition.maxSteps,
        name: definition.id,
    };
};

// ── Types and constants ───────────────────────────────────────────────────────

export const CoreProviders = ["openai", "anthropic", "google", "groq", "fal", "openrouter", "xai", "luma", "replicate", "fireworks", "bfl", "klingai"] as const;
export type CoreProvider = (typeof CoreProviders)[number];
export type ModelDefinitionProviders = CoreProvider | `internal-${CoreProvider}`;

export type RegistryKey = `${ModelDefinitionProviders | string}:${string}`;
export type Provider = RegistryKey extends `${infer P}:${string}` ? P : never;

export type ImageSize = string;
export type BaseResolution = `${number}x${number}`;

export type ModelFilterCapability =
    | "fast"
    | "vision"
    | "reasoning"
    | "effort_control"
    | "tool_calling"
    | "image_generation"
    | "pdf_comprehension"
    | "img2img"
    | "upscale"
    | "inpaint"
    | "character_ref"
    | "style_ref"
    | "coding";

/**
 * O(1) model lookup map for the backend (actions).
 * Keyed by model ID, value is the raw ModelDefinition from MODEL_REGISTRY.
 * Raw ModelDefinition — just the fields the backend needs.
 */
export const MODEL_LOOKUP: ReadonlyMap<string, ModelDefinition> = new RetiredAliasMap(
    MODEL_REGISTRY.filter((definition) => definition.provider !== "external").map((definition) => [definition.id, definition] as const),
);

/**
 * Code-unit comparison, i.e. what `Array#sort()` does by default for strings.
 *
 * `MODELS_VERSION` is a cache key, so the ordering must not drift — a
 * locale-aware comparator would silently change every cached model version.
 */
const compareCodeUnits = (a: string, b: string): number => {
    if (a < b) {
        return -1;
    }

    if (a > b) {
        return 1;
    }

    return 0;
};

/**
 * Version string derived from model IDs for cache invalidation.
 */
export const MODELS_VERSION: string = (() => {
    const modelIds = MODEL_REGISTRY.filter((definition) => definition.provider !== "external")
        .map((m) => m.id)
        .toSorted(compareCodeUnits)
        .join(",");
    let hash = 5381;

    for (const character of modelIds) {
        // DJB2. `Math.imul(hash, 32)` is `hash << 5` without the bitwise
        // operator: both truncate to int32 first, so the digest is unchanged.
        hash = Math.imul(hash, 32) + hash + (character.codePointAt(0) ?? 0);
    }

    return hash.toString(36);
})();

// ── Catalog types and exports ─────────────────────────────────────────────────

/**
 * Lean display entry for marketing pages (footer, /models route, landing page).
 * Derived from MODEL_REGISTRY where listed: true and enabled !== false.
 */
export interface ModelCatalogEntry {
    desc: string;
    mode: "image" | "music" | "text" | "video";
    name: string;
    /** Canonical provider name — must match PROVIDER_ICONS keys in marketing components */
    provider: string;
    slug: string;
    tier: "budget" | "fast" | "frontier" | "high-quality" | "medium";
}

const deriveCatalog = (mode: "text" | "image" | "video" | "music"): ModelCatalogEntry[] =>
    MODEL_REGISTRY.filter((m) => m.listed && m.enabled !== false && (m.mode ?? "text") === mode && m.slug).map((m): ModelCatalogEntry => {
        return {
            desc: m.desc ?? "",
            mode,
            name: m.name ?? m.id,
            provider: m.displayProvider ?? m.provider,
            slug: m.slug as string,
            tier: m.tier ?? "medium",
        };
    });

/** Text models listed on marketing pages (respects enabled flag). */
export const TEXT_CATALOG: ModelCatalogEntry[] = deriveCatalog("text");

/** Image models listed on marketing pages (respects enabled flag). */
export const IMAGE_CATALOG: ModelCatalogEntry[] = deriveCatalog("image");

/** Video models listed on marketing pages (respects enabled flag). */
export const VIDEO_CATALOG: ModelCatalogEntry[] = deriveCatalog("video");

/** Music models listed on marketing pages (respects enabled flag). */
export const MUSIC_CATALOG: ModelCatalogEntry[] = deriveCatalog("music");

/** All listed models combined. */
export const ALL_CATALOG: ModelCatalogEntry[] = [...TEXT_CATALOG, ...IMAGE_CATALOG, ...VIDEO_CATALOG, ...MUSIC_CATALOG];
