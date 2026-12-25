/**
 * The extension manifest, for either browser.
 *
 * Pure (no `chrome.*`, no Vite) so both variants are unit-tested, and so
 * `manifest.config.ts` stays a thin adapter from the build's env to this.
 *
 * Both builds sign in through `identity.launchWebAuthFlow` (see
 * `src/lib/extension-grant.ts`), so both carry `identity`, and neither has host
 * access to the app origin: the extension never fetches it, it only opens it in
 * the sign-in window.
 *
 * What differs for Firefox, and why:
 *
 * - `background.scripts`, not `service_worker` — Firefox MV3 runs background
 *   scripts as an event page and does not support `service_worker`.
 * - `sidebar_action` instead of `side_panel`/`sidePanel` — Firefox's sidebar API.
 * - `browser_specific_settings.gecko` — a fixed add-on id (required to sign an
 *   MV3 add-on, and what the sign-in redirect URI is derived from) plus the
 *   data-collection declaration AMO requires of new submissions.
 */
/* eslint-disable perfectionist/sort-objects -- manifest keys follow the order of the browser's manifest documentation, which is how the emitted manifest.json reads */
import type { ManifestV3Export } from "@crxjs/vite-plugin";

export type TargetBrowser = "chrome" | "firefox";

/**
 * The add-on id. `identity.getRedirectURL()` is derived from it, so changing it
 * changes the redirect URI the backend must list in
 * `TRUSTED_EXTENSION_REDIRECT_URIS`.
 */
export const GECKO_ID = "anole-chat@neore.ai";

/**
 * `data_collection_permissions` needs Firefox 140 (desktop); `storage.session`,
 * `scripting` and MV3 host-permission prompts are all older.
 */
export const FIREFOX_MIN_VERSION = "140.0";

const ICONS = { 16: "public/icon-16.png", 32: "public/icon-32.png", 48: "public/icon-48.png", 128: "public/icon-128.png" };

export const SIDEBAR_PATH = "src/sidepanel/index.html";
export const BACKGROUND_PATH = "src/background/index.ts";

export interface ManifestInput {
    browser: TargetBrowser;
    /** Vite's command: the CSP is added to builds only. */
    command: "build" | "serve";
    description: string;
    gatewayUrl?: string;
    lunoraUrl?: string;
    name: string;
    version: string;
}

/** `https://host:port/*` for a configured origin, or nothing when it is unset or unparsable. */
export const toMatchPattern = (value: string | undefined): string | undefined => {
    if (!value) {
        return undefined;
    }

    try {
        const { host, protocol } = new URL(value);

        return `${protocol}//${host}/*`;
    } catch {
        return undefined;
    }
};

const originOf = (value: string | undefined): string | undefined => {
    try {
        return value ? new URL(value).origin : undefined;
    } catch {
        return undefined;
    }
};

const present = <T>(value: T | undefined): value is T => value !== undefined;

const HTTP_SCHEME = /^http/;

type Manifest = Extract<ManifestV3Export, { manifest_version: number }>;

/** The crxjs manifest type plus the Firefox key it does not declare. */
export type ExtensionManifest = Manifest & {
    sidebar_action?: {
        default_icon?: Record<number, string>;
        default_panel: string;
        default_title?: string;
        open_at_install?: boolean;
    };
};

export const buildManifest = (input: ManifestInput): ExtensionManifest => {
    const isFirefox = input.browser === "firefox";

    // Host access is limited to our own origins: the Lunora backend (RPC and the
    // grant routes) and the LLM gateway (chat start + stream). Nothing else is ever fetched, and page
    // content is read through `activeTab` + `scripting`, which needs no host
    // permission at all — so there is no `<all_urls>` and no persistent content
    // script. (A site the person lets agents use is asked for by name, `optional_host_permissions` below.) These grants are also what exempt the extension's requests from
    // CORS, which is why the backend needs no origin allow-listing for it.
    const configured = [input.lunoraUrl, input.gatewayUrl];
    const hostPermissions = [...new Set(configured.map((value) => toMatchPattern(value)).filter(present))];

    // `connect-src` repeats that list so a compromised dependency cannot exfiltrate
    // to anywhere else. The Lunora client also speaks WebSocket to the backend.
    const origins = [...new Set(configured.map((value) => originOf(value)).filter(present))];
    const socketOrigins = origins.map((origin) => origin.replace(HTTP_SCHEME, "ws"));
    const connectSources = ["'self'", ...origins, ...socketOrigins].join(" ");

    // activeTab + scripting: read the CURRENT tab only, only after the user
    // invokes the extension on it (toolbar, context menu, shortcut).
    // contextMenus: the page/selection actions. storage: settings and the
    // background -> panel hand-off. identity: sign-in, see the file header.
    // sidePanel: Chrome's panel (Firefox declares `sidebar_action` instead).
    const permissions = ["activeTab", "contextMenus", "identity", "scripting", ...(isFirefox ? [] : ["sidePanel"]), "storage"].toSorted((a, b) =>
        a.localeCompare(b),
    );

    const manifest: ExtensionManifest = {
        manifest_version: 3,
        name: input.name,
        description: input.description,
        version: input.version,
        icons: ICONS,
        action: {
            default_icon: ICONS,
            default_title: "Open Neore",
        },
        permissions: permissions as Manifest["permissions"],
        host_permissions: hostPermissions,
        // Nothing until the person allows an agent one site: `permissions.request` then asks for that host alone (`src/agent-browser/`).
        optional_host_permissions: ["https://*/*"],
        commands: {
            "open-side-panel": {
                description: "Open Neore",
                suggested_key: { default: "Alt+Shift+K", mac: "Alt+Shift+K" },
            },
            "chat-with-page": {
                description: "Chat with the current page",
                suggested_key: { default: "Alt+Shift+P", mac: "Alt+Shift+P" },
            },
        },
        // Build only: `vite dev` serves the pages from its own server over HMR,
        // which this policy would (correctly) refuse to connect to.
        ...(input.command === "build" && {
            content_security_policy: {
                // 'wasm-unsafe-eval' is for the syntax highlighter's regex engine in
                // rendered code blocks; no 'unsafe-eval', no remote script.
                extension_pages: `script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; connect-src ${connectSources}`,
            },
        }),
    };

    if (!isFirefox) {
        return {
            ...manifest,
            minimum_chrome_version: "116",
            background: { service_worker: BACKGROUND_PATH, type: "module" },
            side_panel: { default_path: SIDEBAR_PATH },
        };
    }

    return {
        ...manifest,
        // crxjs emits the loader as `{ scripts: [loader], type: 'module' }`.
        background: { scripts: [BACKGROUND_PATH] },
        sidebar_action: {
            default_icon: ICONS,
            default_panel: SIDEBAR_PATH,
            default_title: "Neore",
            open_at_install: false,
        },
        browser_specific_settings: {
            gecko: {
                id: GECKO_ID,
                strict_min_version: FIREFOX_MIN_VERSION,
                // What leaves the browser, and only on the user's action: their
                // sign-in (authenticationInfo), their chats (personalCommunications)
                // and the page or selection they choose to share (websiteContent).
                data_collection_permissions: {
                    required: ["authenticationInfo", "personalCommunications", "websiteContent"],
                },
            },
        },
    };
};
