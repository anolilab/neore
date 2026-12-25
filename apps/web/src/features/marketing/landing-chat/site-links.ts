import { msg } from "@lingui/core/macro";
import type { ModelCatalogEntry } from "@neore/ai/models";
import { IMAGE_CATALOG, TEXT_CATALOG, VIDEO_CATALOG } from "@neore/ai/models";

/** Picked by hand: the catalogue has no release date to sort by, and it also lists models the chat cannot run (`provider: "external"`). A model that leaves the catalogue leaves the menu too. */
const pick = (catalog: ModelCatalogEntry[], slugs: string[]): ModelCatalogEntry[] =>
    slugs.map((slug) => catalog.find((model) => model.slug === slug)).filter((model) => model !== undefined);

/** `hash` is the section of the models page. */
export const MODEL_KINDS = [
    { hash: "text-models", label: msg`Text`, models: pick(TEXT_CATALOG, ["claude-opus-4-6", "gpt-5-2", "gemini-3-1-pro", "grok-4", "mistral-large-3"]) },
    { hash: "image-models", label: msg`Images`, models: pick(IMAGE_CATALOG, ["nano-banana-pro", "gpt-image-2", "flux-2-pro", "seedream-5-pro", "recraft-v4"]) },
    { hash: "video-models", label: msg`Video`, models: pick(VIDEO_CATALOG, ["veo-3-1", "seedance-2-0", "kling-3-0", "hailuo-2-3-pro", "pika-v2-2"]) },
] as const;

/** Where Neore runs and there is a page to send people to. A place without `to` is a page of the documentation. */
export const APPS = [
    { detail: msg`Nothing to install`, label: msg`Browser`, to: "/chat" },
    { detail: msg`macOS, Windows and Linux`, label: msg`Desktop`, to: "/download" },
    { detail: msg`Telegram, WhatsApp, Slack or Discord`, doc: "messenger", label: msg`Messenger` },
    { detail: msg`Neore in your own code`, doc: "api", label: msg`API` },
] as const;

export const SALES_HREF = "mailto:sales@neore.ai";
