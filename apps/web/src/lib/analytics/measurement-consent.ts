/**
 * The visitor's measurement consent, and the gate PostHog's start waits at. The consent code that reads the stored choice loads after the
 * page (`lib/consent/consent-host.tsx`), so until it has, nothing here is known and PostHog must not start.
 */

const consent: { measurement?: boolean } = {};

const gate: { open: () => void } = { open: () => {} };

const settled = new Promise<void>((resolve) => {
    gate.open = resolve;
});

/** The measurement consent last recorded; `undefined` until the consent code has loaded and read it. */
export const getMeasurementConsent = (): boolean | undefined => consent.measurement;

/** Keeps the choice and opens the gate. The app records it through `setMeasurementConsent`, which also sees to what was queued. */
export const recordMeasurementConsent = (granted: boolean): void => {
    consent.measurement = granted;
    gate.open();
};

/**
 * The stored choice cannot be read on this page for now (the consent code did not load): PostHog starts as for a visitor who has not
 * agreed (`UNREAD_CHOICE_OPTIONS`). A later `setMeasurementConsent` applies the real answer.
 */
export const markMeasurementConsentUnread = (): void => {
    gate.open();
};

/** Resolves once the choice has been read, or cannot be for now. */
export const whenMeasurementConsentSettled = async (): Promise<void> => {
    await settled;
};
