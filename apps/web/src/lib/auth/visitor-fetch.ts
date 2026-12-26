/**
 * Requests this Worker makes to the backend for a visitor. The backend sees the Worker, not the visitor, so each one carries the address the
 * visitor came from, signed (`packages/client-address`): an organization may let its members in only from certain addresses.
 *
 * Server only: in the browser `fetch` goes to the backend itself.
 */
import { edgeAddressOf, withClientAddress } from "@neore/client-address";

/** `visitor`: the headers of the request the Worker is answering. */
export const sendForVisitor = async (input: RequestInfo | URL, init: RequestInit | undefined, visitor: Headers): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    const headers = await withClientAddress(init?.headers ?? request?.headers, {
        address: edgeAddressOf(visitor),
        key: process.env.CLIENT_ADDRESS_KEY,
        method: init?.method ?? request?.method ?? "GET",
        url: request?.url ?? String(input),
    });

    return await fetch(input, { ...init, headers });
};

/** `fetch` for a client that runs while a request is being answered (`LunoraClient`, server-side rendering). */
export const visitorFetch: typeof fetch = async (input, init) => {
    const { getRequestHeaders } = await import("@tanstack/react-start/server");
    let visitor = new Headers();

    try {
        visitor = new Headers(getRequestHeaders());
    } catch {
        // No request is being answered (any more), so there is no visitor to speak for: it goes out without an address.
    }

    return await sendForVisitor(input, init, visitor);
};
