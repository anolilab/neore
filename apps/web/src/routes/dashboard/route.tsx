import { Authenticated } from "@lunora/react";
import { createFileRoute, redirect } from "@tanstack/react-router";

import RailLayout from "@/features/layout/components/rail-layout";
import { adminPathFor, anchorFromHash, settingsAnchorForPath, settingsLocation, settingsTabForPath } from "@/features/settings/lib/settings-link";
import { requireSession } from "@/lib/auth/route-guard";

export const Route = createFileRoute("/dashboard")({
    beforeLoad: ({ context, location }) => {
        requireSession(context, location);

        // Settings are a modal now. An old settings URL (a bookmark, an email, a notification) opens it over the chat.
        const settingsTab = settingsTabForPath(location.pathname);

        if (settingsTab) {
            // The router's hash may carry its "#" and be percent-encoded; the modal looks the anchor up as an element id.
            throw redirect(settingsLocation(settingsTab, anchorFromHash(location.hash) ?? settingsAnchorForPath(location.pathname)));
        }

        // Admin moved to its own pages.
        const adminPath = adminPathFor(location.pathname);

        if (adminPath) {
            throw redirect({ href: adminPath });
        }
    },
    component: () => (
        <Authenticated>
            <RailLayout />
        </Authenticated>
    ),
});
