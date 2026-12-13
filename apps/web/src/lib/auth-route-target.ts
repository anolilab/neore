import type { FileRouteTypes } from "@/routeTree.gen";

/**
 * Turns an auth-UI href such as `/auth/sign-in?redirectTo=/x` into a router target. The router
 * reads a string `to` as a bare pathname, so the query must become `search` and the fragment `hash`,
 * or they are encoded into the path and lost. A chat's message anchor (`/chat/<thread>#message-<id>`)
 * is a fragment the thread reads to jump to the message.
 */
export const toRouteTarget = (href: string) => {
    const hashStart = href.indexOf("#");
    const hash = hashStart === -1 ? "" : href.slice(hashStart + 1);
    const withoutHash = hashStart === -1 ? href : href.slice(0, hashStart);
    const queryStart = withoutHash.indexOf("?");
    const rawPath = queryStart === -1 ? withoutHash : withoutHash.slice(0, queryStart);
    const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const to = normalizedPath.replaceAll(/\/+/g, "/") as FileRouteTypes["to"];

    return {
        hash: hash || undefined,
        search: queryStart === -1 ? undefined : Object.fromEntries(new URLSearchParams(withoutHash.slice(queryStart + 1))),
        to,
    };
};
