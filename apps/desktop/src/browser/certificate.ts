/**
 * What a certificate the system does not trust is refused for, and whether the person may open its page all the same. Pure: a certificate and
 * Chromium's word on it in, a judgement out. Chromium names only the worst thing it found (a key anyone can break hides behind an unknown
 * authority), so the rest is read from the certificate itself.
 */
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";

import { cutText } from "@neore/ai/utils";

import { shown } from "../shown.js";
import { isPrivateTarget } from "./address.js";

export interface UntrustedCertificate {
    /** SHA-256 of the whole certificate: what an exception is for. */
    fingerprint: string;
    /** Who it says it is from and for. A stranger wrote both. */
    issuer: string;
    /** What is wrong with it, in our words. */
    problems: string[];
    subject: string;
}

/** Nobody may go on: only why. */
export interface RefusedCertificate {
    reason: string;
}

const UNKNOWN_AUTHORITY = "net::ERR_CERT_AUTHORITY_INVALID";
const OTHER_NAME = "net::ERR_CERT_COMMON_NAME_INVALID";
const OTHER_DATE = "net::ERR_CERT_DATE_INVALID";

const REASONS: Readonly<Record<string, string>> = {
    "net::ERR_CERT_REVOKED": "Its certificate was withdrawn by the authority that issued it.",
    "net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN": "Its certificate is not one this site is known to use.",
};
const WEAK = "Its certificate is too weak: others could forge it.";
const BROKEN = "Its certificate is damaged.";

const MIN_RSA_BITS = 2048;
/** RSA and ECDSA over SHA-256, SHA-384 and SHA-512. */
const STRONG_SIGNATURES: ReadonlySet<string | undefined> = new Set([
    "1.2.840.10045.4.3.2",
    "1.2.840.10045.4.3.3",
    "1.2.840.10045.4.3.4",
    "1.2.840.113549.1.1.11",
    "1.2.840.113549.1.1.12",
    "1.2.840.113549.1.1.13",
]);

const BRACKETS = /[[\]]/gu;

const MAX_NAME = 80;
/** A name of hidden characters alone is spelled out in many more. */
const MAX_SHOWN = 200;

/** The address an exception is for: scheme, host and port. A page's `wss:` socket reaches the same server under the same certificate as its `https:`. */
export const secureAddress = (raw: string): string | undefined => {
    const url = URL.parse(raw);

    return url !== null && (url.protocol === "https:" || url.protocol === "wss:") ? `https://${url.host}` : undefined;
};

const isStrong = ({ publicKey, signatureAlgorithmOid }: X509Certificate): boolean => {
    const { asymmetricKeyDetails, asymmetricKeyType } = publicKey;
    const isStrongKey = asymmetricKeyType === "ec" || (asymmetricKeyType === "rsa" && (asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS);

    return isStrongKey && STRONG_SIGNATURES.has(signatureAlgorithmOid);
};

const namesHost = (certificate: X509Certificate, hostname: string): boolean => {
    const host = hostname.replaceAll(BRACKETS, "");

    return (isIP(host) === 0 ? certificate.checkHost(host, { subject: "never" }) : certificate.checkIP(host)) !== undefined;
};

/** The common name or, without one, the organization, with everything that hides or turns text spelled out. */
const nameIn = (principal: object): string => {
    const { CN, O } = principal as Record<string, string | string[] | undefined>;
    const name = [CN ?? O ?? ""].flat().join(", ");

    return name.trim() === "" ? "(no name)" : cutText(shown(cutText(name, MAX_NAME)), MAX_SHOWN);
};

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);

export interface CertificateFinding {
    /** The certificate as PEM. */
    data: string;
    /** Chromium's error, as `certificate-error` gives it. */
    error: string;
    now: number;
    url: string;
}

const read = ({ data, error, now, url }: CertificateFinding): RefusedCertificate | UntrustedCertificate => {
    const certificate = new X509Certificate(data);
    const { hostname } = new URL(url);

    if (!isStrong(certificate)) {
        return { reason: WEAK };
    }

    const { issuer, subject } = certificate.toLegacyObject();
    const { validFromDate: from, validToDate: to } = certificate;

    return {
        fingerprint: certificate.fingerprint256,
        issuer: nameIn(issuer),
        problems: [
            error === UNKNOWN_AUTHORITY ? "No authority this computer trusts has signed it." : "",
            error === OTHER_NAME || !namesHost(certificate, hostname) ? "It was made for another address than this one." : "",
            now < from.getTime() ? `It is valid only from ${dayOf(from)}.` : "",
            now > to.getTime() ? `It ended on ${dayOf(to)}.` : "",
        ].filter((problem) => problem !== ""),
        subject: nameIn(subject),
    };
};

/**
 * An unknown authority is what a self-signed or privately signed certificate gives, often with a name or a date that does not fit. Those two
 * alone mean that an authority this computer trusts did sign it: on this computer or its network that is a developer's own, on the internet it
 * is a mistake of the site or somebody in between, and stays refused.
 */
export const judgeCertificate = (finding: CertificateFinding): RefusedCertificate | UntrustedCertificate => {
    const { error, url } = finding;
    const isOwn = (error === OTHER_NAME || error === OTHER_DATE) && isPrivateTarget(URL.parse(url)?.hostname ?? "");

    if (error !== UNKNOWN_AUTHORITY && !isOwn) {
        return { reason: REASONS[error] ?? `Its certificate cannot be accepted (${error.replace("net::", "")}).` };
    }

    try {
        return read(finding);
    } catch {
        return { reason: BROKEN };
    }
};
