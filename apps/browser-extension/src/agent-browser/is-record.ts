/** Whether a value read from storage or an envelope has fields at all; what they hold is judged one by one. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- unknown on purpose: the caller checks each field it reads
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
