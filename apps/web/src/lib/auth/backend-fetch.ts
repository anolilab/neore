import { createIsomorphicFn } from "@tanstack/react-start";

import { visitorFetch } from "./visitor-fetch";

/** The `fetch` that reaches the backend: the browser's own, or on the server the one that says whose request it is. */
export const getBackendFetch = createIsomorphicFn()
    .server((): typeof fetch => visitorFetch)
    .client((): typeof fetch => fetch.bind(globalThis));
