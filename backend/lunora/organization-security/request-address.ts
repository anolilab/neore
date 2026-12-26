/** Where a request came from, for the address rule. The one place that says so: never read `cf-connecting-ip` for it. */
import { CLIENT_ADDRESS_HEADER, clientAddressKey, edgeAddressOf, readClientAddress } from "@neore/client-address";

let known = { key: "", secret: "" };

/** `null` when it cannot be known: another Worker's call without our signature, or a request with no address at all. */
export const addressOfRequest = async (request: Pick<Request, "headers" | "method" | "url">): Promise<string | null> => {
    if (!request.headers.has(CLIENT_ADDRESS_HEADER)) {
        return edgeAddressOf(request.headers);
    }

    const secret = process.env.LLM_GATEWAY_SIGNING_SECRET;

    if (!secret) {
        return null;
    }

    if (known.secret !== secret) {
        known = { key: await clientAddressKey(secret), secret };
    }

    return await readClientAddress(request, known.key);
};
