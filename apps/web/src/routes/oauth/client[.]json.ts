import { buildClientMetadataDocument } from "@neore/backend/connectors/client-metadata";
import { createFileRoute } from "@tanstack/react-router";

import env from "@/lib/env";

/**
 * The OAuth client metadata document for this site: an authorization server that supports
 * client ID metadata documents fetches it at the `client_id` URL (the URL of this very route)
 * to learn the app's name and its one redirect URI. Public, read-only and built from the site
 * URL alone, so it carries no secret and nothing from the request.
 */
export const Route = createFileRoute("/oauth/client.json")({
    server: {
        handlers: {
            GET: () => {
                const document = buildClientMetadataDocument(env.VITE_SITE_URL);

                // An http, loopback or address-literal site cannot be fetched by an authorization server, so it offers none.
                if (!document) {
                    return new Response("Not found", { status: 404 });
                }

                return Response.json(document, { headers: { "Cache-Control": "public, max-age=3600" } });
            },
        },
    },
});
