import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { hasNativeCapability } from "@/lib/native/bridge";

/** The tab is behind a flag until it can stop what it shows, and there is nothing to show outside a desktop app that can tell. */
const DIAGNOSTICS_FLAG = "diagnostics-page";

export const useDiagnosticsShown = (): boolean => useFeatureFlagEnabled(DIAGNOSTICS_FLAG) === true && hasNativeCapability("usage");
