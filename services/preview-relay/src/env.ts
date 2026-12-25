import type { PreviewShare } from "./share";

export interface RelayEnv {
    /** Where the shares' objects are kept (`eu` in production). Unset outside a deploy: workerd has no jurisdictions of its own. */
    DATA_JURISDICTION?: string;
    /** The registrable domain that serves shares and nothing else. Without it the relay serves nothing. */
    PREVIEW_DOMAIN?: string;
    PREVIEW_SHARE: DurableObjectNamespace<PreviewShare>;
    /** Signs the tickets; the backend holds the other copy. */
    PREVIEW_TICKET_KEY?: string;
    /** The app's own origin: the one page that may show a share in a frame. */
    SITE_URL?: string;
}

export interface RelayConfig {
    domain: string;
    site: string;
    ticketKey: string;
}

/** The three values together, or undefined: a relay that is half set up is off. */
export const configOf = ({ PREVIEW_DOMAIN, PREVIEW_TICKET_KEY, SITE_URL }: RelayEnv): RelayConfig | undefined =>
    PREVIEW_DOMAIN && PREVIEW_TICKET_KEY && SITE_URL
        ? { domain: PREVIEW_DOMAIN.toLowerCase(), site: new URL(SITE_URL).origin, ticketKey: PREVIEW_TICKET_KEY }
        : undefined;

const BEARER = /^Bearer /u;

/** The ticket a computer connects with. In a header and not in the address, which is what logs keep. */
export const bearerOf = (request: Request): string => request.headers.get("authorization")?.replace(BEARER, "") ?? "";

export const shareStub = (env: RelayEnv, share: string): DurableObjectStub<PreviewShare> => {
    const shares = env.DATA_JURISDICTION === "eu" ? env.PREVIEW_SHARE.jurisdiction("eu") : env.PREVIEW_SHARE;

    return shares.get(shares.idFromName(share));
};
