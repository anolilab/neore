/**
 * Everything of the app that needs `@c15t/*`, in one chunk of its own that `consent-host.tsx` loads after the page. Nothing eagerly
 * loaded may import this file or `@c15t/*`: that puts the library back on the first load (`scripts/check-web-bundle.ts`). The
 * offline start of the desktop shell precaches it (`scripts/sw-app-shell.mjs`).
 */
import { ConsentProvider, hosted, local } from "@c15t/react";
import { ConsentBanner } from "@c15t/react/components/consent-banner";

import env from "@/lib/env";
import MeasurementConsentRecord from "@/providers/measurement-consent-record";
import PostHogConsentSync from "@/providers/posthog-consent-sync";

import ConsentDialog from "./consent-dialog";

const CONSENT_CATEGORIES: ("experience" | "functionality" | "marketing" | "measurement" | "necessary")[] = [
    "necessary",
    "functionality",
    "measurement",
    "marketing",
];

const IS_HOSTED = env.VITE_C15T_MODE === "c15t" && Boolean(env.VITE_C15T_BACKEND_URL);

// Built once: c15t 3 reads `mode` only when the provider mounts. Local mode (the default) resolves the policy in
// the browser with no geolocation, so every visitor is treated as an unknown location and asked to opt in.
const CONSENT_MODE = IS_HOSTED ? hosted({ backendURL: env.VITE_C15T_BACKEND_URL as string }) : local();

export interface ConsentIslandProps {
    /** Only reads the stored choice, for a page whose app is gone (the global error fallback): no banner, dialog or server record. */
    headless?: boolean;
    /** The page's CSP nonce, for the styles the consent components add. */
    nonce?: string;
}

const ConsentIsland = ({ headless = false, nonce }: ConsentIslandProps) => (
    <ConsentProvider options={{ consentCategories: CONSENT_CATEGORIES, mode: CONSENT_MODE, nonce }}>
        <PostHogConsentSync isHosted={IS_HOSTED} />
        {!headless && (
            <>
                <MeasurementConsentRecord />
                <ConsentBanner />
                <ConsentDialog />
            </>
        )}
    </ConsentProvider>
);

export default ConsentIsland;
