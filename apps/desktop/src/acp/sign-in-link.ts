/**
 * The sign-in link an agent asks this host to show. It comes from the agent, so it is untrusted input: it is parsed, only a
 * plain `https` address is kept, and the person sees its host name first. It is never opened by this module, and no function
 * here writes it to a log or puts it in an error.
 */

/** A link the person can open: `host` is what the parser says it is, in ASCII (a look-alike letter shows as `xn--…`). */
export interface SignInLink {
    host: string;
    url: string;
}

const MAX_URL_LENGTH = 2048;
const MAX_MESSAGE_BYTES = 300;

/** What a cut inside a character leaves at the end. */
const TRAILING_BREAK = /\u{FFFD}$/u;

/** A dotted-quad or a bracketed address: a sign-in page of an account provider has a name. */
const IP_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[.*\])$/u;

/** The link, or `undefined` when it is not a plain `https` address with a real host name: no user name, no password, no address literal. */
export const parseSignInLink = (raw: string): SignInLink | undefined => {
    if (raw.length > MAX_URL_LENGTH) {
        return undefined;
    }

    const url = URL.parse(raw);

    if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
        return undefined;
    }

    const host = url.hostname;

    if (!host.includes(".") || IP_HOST.test(host)) {
        return undefined;
    }

    // The address is judged as it will be sent: normalizing can make it longer than what was read, and the core refuses a link over the limit.
    if (new TextEncoder().encode(url.href).length > MAX_URL_LENGTH) {
        return undefined;
    }

    return { host, url: url.href };
};

/**
 * The agent's own words beside the link (for a device flow, the code the provider's page asks for), as plain text: control
 * characters are dropped and it is cut to {@link MAX_MESSAGE_BYTES} bytes. It is shown and never read, parsed or kept.
 */
export const capSignInMessage = (raw: string): string => {
    // eslint-disable-next-line no-control-regex -- control characters are what is being removed
    const clean = raw.replaceAll(/[\u{0}-\u{1F}\u{7F}-\u{9F}]/gu, " ").trim();
    const bytes = new TextEncoder().encode(clean);

    if (bytes.length <= MAX_MESSAGE_BYTES) {
        return clean;
    }

    // A cut inside a character leaves a replacement mark at the end; it is dropped.
    return new TextDecoder().decode(bytes.slice(0, MAX_MESSAGE_BYTES)).replace(TRAILING_BREAK, "");
};
