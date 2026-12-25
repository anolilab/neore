/** Which sites an agent may use in the person's browser (`docs/agents/extension-agent-browser.md`, rules 1 and 2). Pure: judged on parsed addresses. */
import { APP_URL, LLM_GATEWAY_URL, LUNORA_URL } from "@/lib/env";

/** `URL.parse` is newer than the oldest browser this extension runs in. */
export const parseAddress = (address: string): URL | undefined => {
    try {
        return new URL(address);
    } catch {
        return undefined;
    }
};

/** The host of a configured address, or none. */
const hostOf = (address: string): string[] => {
    const host = parseAddress(address)?.hostname;

    return host ? [host] : [];
};

/**
 * Sites no agent may use, with every subdomain. On Neore an agent could approve its own calls; on the others it could sign in as the person elsewhere, read
 * every password, or install another extension.
 */
const NEVER = [
    // Neore
    ...hostOf(APP_URL),
    ...hostOf(LUNORA_URL),
    ...hostOf(LLM_GATEWAY_URL),
    "neore.ai",
    // Sign-in of identity providers
    "accounts.google.com",
    "myaccount.google.com",
    "passwords.google.com",
    "login.microsoftonline.com",
    "login.live.com",
    "account.live.com",
    ...["account", "entra", "login", "myaccount", "mysignins"].map((name) => `${name}.microsoft.com`),
    "appleid.apple.com",
    "account.apple.com",
    "id.apple.com",
    ...["okta", "okta-emea", "okta-gov", "oktapreview"].map((name) => `${name}.com`),
    ...["asia", "ca", "com", "com.au", "eu"].map((ending) => `pingone.${ending}`),
    "pingidentity.com",
    "jumpcloud.com",
    "signin.aws.amazon.com",
    "id.atlassian.com",
    "accounts.firefox.com",
    "auth0.com",
    "duosecurity.com",
    "onelogin.com",
    "login.yahoo.com",
    "login.salesforce.com",
    // Vaults
    ...["ca", "com", "eu"].map((ending) => `1password.${ending}`),
    "bitwarden.com",
    "bitwarden.eu",
    "lastpass.com",
    "dashlane.com",
    ...["ca", "com", "com.au", "eu", "jp", "us"].map((ending) => `keepersecurity.${ending}`),
    "nordpass.com",
    "nordaccount.com",
    "enpass.io",
    "icloud.com",
    ...["com", "com.au", "eu", "in", "jp"].map((ending) => `vault.zoho.${ending}`),
    "proton.me",
    "roboform.com",
    // Extension stores
    "chrome.google.com",
    "chromewebstore.google.com",
    "addons.mozilla.org",
    "microsoftedge.microsoft.com",
    "addons.opera.com",
];

const PUBLIC_NAME = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z][a-z\d-]*[a-z\d]$/u;
const LOCAL_ENDING = /\.(?:home|internal|intranet|lan|local|localdomain|localhost|test)$/u;

/** A name of the internet: at least one dot, no address of a machine, nothing of this computer or its network. */
const isPublicName = (host: string): boolean => PUBLIC_NAME.test(host) && !LOCAL_ENDING.test(host);

/**
 * The host an agent may be sent to, or the reason it may not. `https` only, on its own port, with no name or password in the address: `https://bank@evil.example`
 * is a page of the second.
 */
export const siteOf = (address: string): { host: string; url: URL } | { refused: string } => {
    const url = parseAddress(address);

    if (url?.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
        return { refused: "Only an ordinary https:// address can be opened in the user's browser." };
    }

    // A trailing dot names the same machine and matches no list.
    const host = url.hostname.toLowerCase();

    if (!isPublicName(host)) {
        return { refused: "Only a site on the internet can be opened in the user's browser." };
    }

    if (NEVER.some((name) => host === name || host.endsWith(`.${name}`))) {
        return { refused: `${host} is never open to agents.` };
    }

    return { host, url };
};

/** The browser's host permission for one site. */
export const originPattern = (host: string): string => `https://${host}/*`;

/** An address as the agent and the chat are told it: without the values it carries. */
export const plainAddress = ({ origin, pathname, searchParams }: URL): string => {
    const names = [...new Set(searchParams.keys())];

    return `${origin}${pathname}${names.length > 0 ? ` (with ${names.slice(0, 8).join(", ").slice(0, 200)})` : ""}`;
};
