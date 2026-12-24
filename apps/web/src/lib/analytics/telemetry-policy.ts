/**
 * The organization's telemetry switch on this page (`telemetry: "off"` in its policy). While it holds, or while a signed-in
 * member's organization has not answered yet, nothing leaves: `dropWhenTelemetryIsOff` runs in PostHog's `before_send`, which every
 * capture passes, automatic ones and recordings included, and in the hooks of its own the console logs and metrics have. Opting out would not do: `cookieless_mode: "on_reject"` still sends
 * cookieless events after a refusal.
 *
 * Feature flags are still looked up: they decide what the app shows and record no event.
 */
/** Set while the last known answer is "off", so a returning member's page sends nothing before the session answers. */
export const TELEMETRY_OFF_KEY = "neore:organization-telemetry-off";

export type OrganizationTelemetry = "off" | "on" | "pending";

const readMarker = (): boolean => {
    try {
        return globalThis.localStorage.getItem(TELEMETRY_OFF_KEY) === "1";
    } catch {
        return false;
    }
};

const writeMarker = (isOff: boolean): void => {
    try {
        if (isOff) {
            globalThis.localStorage.setItem(TELEMETRY_OFF_KEY, "1");
        } else {
            globalThis.localStorage.removeItem(TELEMETRY_OFF_KEY);
        }
    } catch {
        // Storage blocked: the page itself still holds the answer, a later one waits for the session.
    }
};

const state: { telemetry?: OrganizationTelemetry } = {};

/** `pending` keeps the marker: an organization that has not answered has not turned anything back on. */
export const setOrganizationTelemetry = (telemetry: OrganizationTelemetry): void => {
    state.telemetry = telemetry;

    if (telemetry !== "pending") {
        writeMarker(telemetry === "off");
    }
};

export const isTelemetryBlocked = (): boolean => (state.telemetry === undefined ? readMarker() : state.telemetry !== "on");

export const dropWhenTelemetryIsOff = <T>(sent: T | null): T | null => (isTelemetryBlocked() ? null : sent);
