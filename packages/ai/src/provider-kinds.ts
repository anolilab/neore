/** Every provider id a model definition carries. `external` is listed-only (no API), so no run is ever served by it. */
export const PROVIDER_KINDS = [
    "groq",
    "openai",
    "xai",
    "openrouter",
    "requesty",
    "fal",
    "google",
    "klingai",
    "luma",
    "replicate",
    "fireworks",
    "bfl",
    "cloudflare",
    "external",
] as const;
