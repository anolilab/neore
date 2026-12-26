import { parse } from "tldts";

import { proofName } from "./domain-proof";

const TRAILING_DOT = /\.$/u;

/** Anything but a host: a port, a path or a login in the text would be cut off by the URL parser instead of refused. */
const NOT_A_HOST = /[\s/:?#@\\[\]%]/u;

/** A host with a dot, in letters, digits and hyphens alone. The provider's row lists domains with commas between them, so no name may hold one. */
const HOST = /^[\da-z-]+(?:\.[\da-z-]+)+$/u;

/** A name as DNS has it: lower case, without a trailing dot, and an international one in its ASCII form. */
const canonicalHost = (value: string): string | undefined => {
    const host = value.trim().replace(TRAILING_DOT, "");

    if (host === "" || NOT_A_HOST.test(host) || !URL.canParse(`http://${host}`)) {
        return undefined;
    }

    const { hostname } = new URL(`http://${host}`);

    // The URL parser also folds look-alikes (`ａｃｍｅ.com`) into plain letters. A name that is not written as it reads is nobody's address,
    // label by label: only an international one (`xn--`) is read in another form than it was written.
    const written = host.toLowerCase().split(".");
    const isAsWritten = hostname.split(".").every((label, index) => label === written[index] || label.startsWith("xn--"));

    return HOST.test(hostname) && isAsWritten ? hostname : undefined;
};

/**
 * A domain a company can own and prove, in canonical form, or `undefined`: a registrable name or a name below one, never a public
 * suffix (`co.uk`), an address or a name without a known ending.
 */
export const normalizeDomain = (value: string): string | undefined => {
    const host = canonicalHost(value);

    // Its proof is a name below it, which has to fit in a DNS name as well.
    if (host === undefined || proofName(host).length > 253) {
        return undefined;
    }

    const { domain, isIcann, isIp } = parse(host);

    return domain && isIcann && !isIp ? host : undefined;
};

/** The domain of an e-mail address in the same form, or `undefined` for text that is not one address. */
export const domainOfEmail = (email: string): string | undefined => {
    const [local, domain, ...rest] = email.trim().split("@");

    return local && domain && rest.length === 0 ? canonicalHost(domain) : undefined;
};
