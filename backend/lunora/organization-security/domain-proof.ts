/**
 * Whether a domain's DNS carries an organization's proof: a TXT record at `_neore-verify.<domain>`, which only somebody who runs
 * the domain can add. A name of its own, so no other record of the domain has to change.
 */
import { fetchWithDeadline } from "../lib/fetch-timeout";

const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";

const DNS_TIMEOUT_MS = 5000;

/** How long a proved domain stays the organization's after its record was first found missing: time to put it back. */
export const PROOF_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** DNS record type and status numbers (RFC 1035, RFC 2136). */
const TYPE_TXT = 16;
const STATUS_OK = 0;
const STATUS_NO_SUCH_NAME = 3;

export const proofName = (domain: string): string => `_neore-verify.${domain}`;

export const proofValue = (token: string): string => `neore-verify=${token}`;

/** `unknown`: the question could not be answered, which says nothing about the domain. */
export type ProofResult = "found" | "missing" | "unknown";

interface DnsAnswer {
    Answer?: { data?: unknown; type?: unknown }[];
    Status?: unknown;
    /** The answer was cut off: what is missing from it may still be there. */
    TC?: unknown;
}

/** A TXT value as DNS-over-HTTPS spells it: one or more quoted parts, which belong together. */
const textOf = (data: string): string => {
    const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map((match) => match[1] ?? "");

    return (parts.length > 0 ? parts.join("") : data).trim();
};

export const checkDomainProof = async (domain: string, token: string, via?: typeof fetch): Promise<ProofResult> => {
    const url = new URL(DOH_ENDPOINT);

    url.searchParams.set("name", proofName(domain));
    url.searchParams.set("type", "TXT");

    try {
        const response = await fetchWithDeadline(url, {
            headers: { accept: "application/dns-json" },
            timeoutMs: DNS_TIMEOUT_MS,
            ...(via && { via: async (input, init) => await via(input as RequestInfo, init) }),
        });

        if (!response.ok) {
            await response.body?.cancel();

            return "unknown";
        }

        const answer = (await response.json()) as DnsAnswer;

        if (answer.Status !== STATUS_OK && answer.Status !== STATUS_NO_SUCH_NAME) {
            return "unknown";
        }

        const expected = proofValue(token);

        if ((answer.Answer ?? []).some((record) => record.type === TYPE_TXT && typeof record.data === "string" && textOf(record.data) === expected)) {
            return "found";
        }

        return answer.TC === true ? "unknown" : "missing";
    } catch {
        return "unknown";
    }
};
