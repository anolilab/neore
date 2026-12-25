/**
 * Feature flags for `ctx.flags` (`@lunora/flags`, OpenFeature): PostHog evaluates them, as it does for the web app. A flag is read for the signed-in user's id,
 * which is the distinct id the web app identifies PostHog with (`posthog.identify(user.id)`), so a percentage rollout by person puts them in the same bucket on the
 * web, the desktop app and the phone (the web's organization group is not sent). Anonymous requests have no id and read every flag as its default. Code with no `ctx` uses `lib/feature-flag.ts`.
 */
import { defineFlags } from "@lunora/flags";

import { createPostHogFlagProvider } from "./lib/posthog-flag-provider";

export default defineFlags({
    identify: (auth) => auth.userId ?? undefined,
    provider: () => createPostHogFlagProvider(),
});
