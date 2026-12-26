import { createFileRoute, redirect } from "@tanstack/react-router";

/** The page moved to `/developers`; the router keeps the visitor's language prefix. */
export const Route = createFileRoute("/(public)/gateway/")({
    beforeLoad: () => {
        throw redirect({ replace: true, statusCode: 308, to: "/developers" });
    },
});
