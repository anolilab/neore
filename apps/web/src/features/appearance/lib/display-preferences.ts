/**
 * UI density, chat width and font family. All live in the `appearance` slice of the UI
 * store and are mirrored to `userSettings` like the accent (see
 * `useAppearanceSettings`). The DOM sees them as `data-density`, `data-chat-width`
 * and `data-font` on `<html>`; `display-presets.css` maps each value to CSS custom
 * properties, so components only consume tokens.
 */

export const DENSITY_IDS = ["compact", "comfortable", "spacious"] as const;

export type DensityId = (typeof DENSITY_IDS)[number];

export const DEFAULT_DENSITY: DensityId = "comfortable";

/** How wide the chat column is on a screen with room for it. `standard` is the reading width; see `display-presets.css`. */
export const CHAT_WIDTH_IDS = ["standard", "wide"] as const;

export type ChatWidthId = (typeof CHAT_WIDTH_IDS)[number];

export const DEFAULT_CHAT_WIDTH: ChatWidthId = "standard";

/** Font families. `inter` is the default sans face (the bundled Geist); no web font is downloaded for any choice. */
export const MAIN_FONT_IDS = ["inter", "system", "serif", "mono", "dyslexic"] as const;

export type MainFontId = (typeof MAIN_FONT_IDS)[number];

export const DEFAULT_MAIN_FONT: MainFontId = "inter";

/**
 * Contrast mode. `system` (the default, and what an absent value means) follows the
 * OS `prefers-contrast: more` setting; `high` and `standard` override it either way.
 */
export const CONTRAST_IDS = ["system", "standard", "high"] as const;

export type ContrastId = (typeof CONTRAST_IDS)[number];

export const DEFAULT_CONTRAST: ContrastId = "system";

export const CONTRAST_ATTRIBUTE = "data-contrast";

export const PREFERS_MORE_CONTRAST_QUERY = "(prefers-contrast: more)";

/**
 * How dark dark mode is. `black` paints the page, the sidebar and the main panel pure black, for OLED screens, where a
 * black pixel is off. It is about this device's screen, so it stays in this browser and is never synced to `userSettings`.
 */
export const DARK_STYLE_IDS = ["standard", "black"] as const;

export type DarkStyleId = (typeof DARK_STYLE_IDS)[number];

export const DEFAULT_DARK_STYLE: DarkStyleId = "standard";

export const DARK_STYLE_ATTRIBUTE = "data-dark-style";

export const isDarkStyleId = (value: unknown): value is DarkStyleId => value === "standard" || value === "black";

export const DENSITY_ATTRIBUTE = "data-density";

export const CHAT_WIDTH_ATTRIBUTE = "data-chat-width";

export const FONT_ATTRIBUTE = "data-font";

const DENSITY_ID_SET: ReadonlySet<string> = new Set(DENSITY_IDS);
const MAIN_FONT_ID_SET: ReadonlySet<string> = new Set(MAIN_FONT_IDS);

const CONTRAST_ID_SET: ReadonlySet<string> = new Set(CONTRAST_IDS);

export const isContrastId = (value: unknown): value is ContrastId => typeof value === "string" && CONTRAST_ID_SET.has(value);

/** The `data-contrast` value to put on `<html>`: only `high` is ever written, anything else leaves the standard tokens. */
export const effectiveContrast = (setting: ContrastId, systemPrefersMore: boolean): "high" | undefined =>
    setting === "high" || (setting === "system" && systemPrefersMore) ? "high" : undefined;

export const isDensityId = (value: unknown): value is DensityId => typeof value === "string" && DENSITY_ID_SET.has(value);

export const isChatWidthId = (value: unknown): value is ChatWidthId => value === "standard" || value === "wide";

/** Unknown or retired values (e.g. the old `roboto-slab`) are not offered and fall back to the default sans. */
export const isMainFontId = (value: unknown): value is MainFontId => typeof value === "string" && MAIN_FONT_ID_SET.has(value);
