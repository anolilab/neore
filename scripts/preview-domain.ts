/**
 * Where shared port previews are served (`services/preview-relay`), from the deploy's environment. All three values or none: unset, no relay is
 * deployed and the feature is off everywhere.
 *
 * The pages on it are code nobody reviewed, so it must be another site than every origin of the product in the browser's sense: a domain of its
 * own, not a subdomain. On a shared registrable domain a page could set cookies the product's hosts receive.
 */

export interface PreviewDeploy {
    domain: string;
    ticketKey: string;
    zoneId: string;
}

const HOSTNAME = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]*[a-z\d]$/u;
const ZONE_ID = /^[\da-f]{32}$/u;
/** Endings under which names are sold one level lower (`example.co.uk`). */
const SECOND_LEVEL = /^(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}$/u;

/** The part of a host name its owner registered. Close enough for a check that may only err by refusing. */
export const registrableDomain = (hostname: string): string => {
    const labels = hostname.toLowerCase().split(".");
    const isSecondLevel = SECOND_LEVEL.test(labels.slice(-2).join("."));

    return labels.slice(isSecondLevel ? -3 : -2).join(".");
};

/** Domains of the product, whatever this stage is served on: a stage on workers.dev does not name them. */
const PRODUCT_DOMAINS: ReadonlySet<string> = new Set(["neore.ai", "neore.chat", "workers.dev"]);

/** The stages that may have the relay. The stages of pull requests share one environment, so two of them would fight over one route. */
const STAGES: ReadonlySet<string> = new Set(["preview", "production", "staging"]);

/** The values, `undefined` when there is no domain. Throws with the reason for a domain that cannot be used, or one without the rest. */
export const previewDeploy = (env: Record<string, string | undefined>, productOrigins: readonly string[], stage: string): PreviewDeploy | undefined => {
    const domain = env.PREVIEW_DOMAIN?.trim().toLowerCase() ?? "";
    const zoneId = env.PREVIEW_ZONE_ID?.trim() ?? "";
    const ticketKey = env.PREVIEW_TICKET_KEY?.trim() ?? "";

    // The key alone may stay behind as a secret after the domain was taken out: that is off as well.
    if (domain === "" || !STAGES.has(stage)) {
        return undefined;
    }

    if (!HOSTNAME.test(domain) || registrableDomain(domain) !== domain) {
        throw new Error(
            `PREVIEW_DOMAIN must be a registered domain itself, such as example.net, not ${JSON.stringify(domain)}: Cloudflare's certificate covers one level of names below it, and that level is the shares'.`,
        );
    }

    const shared = productOrigins.find((origin) => registrableDomain(new URL(origin).hostname) === domain);

    if (shared !== undefined || PRODUCT_DOMAINS.has(domain)) {
        throw new Error(`PREVIEW_DOMAIN must not be a domain of the product, and ${shared ?? domain} is one. Register one that serves nothing else.`);
    }

    if (!ZONE_ID.test(zoneId)) {
        throw new Error("PREVIEW_ZONE_ID must be the id of PREVIEW_DOMAIN's zone (32 hexadecimal characters, on the zone's overview page).");
    }

    if (ticketKey.length < 32) {
        throw new Error("PREVIEW_TICKET_KEY must have at least 32 characters (`openssl rand -hex 32`).");
    }

    return { domain, ticketKey, zoneId };
};
