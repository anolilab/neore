export type TimeZoneMode = "fixed" | "follow";

export const browserTimeZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

export const isKnownTimeZone = (zone: string): boolean => {
    try {
        return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
    } catch {
        return false;
    }
};
