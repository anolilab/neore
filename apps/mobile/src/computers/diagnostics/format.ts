import { COLORS } from "@/lib/colors";

/** Figures as the web's Diagnostics page writes them (`apps/web/src/features/diagnostics/lib/format.ts`). */
const KB_PER_MB = 1024;
const KB_PER_GB = 1024 ** 2;

const number = (value: number, digits: number): string => new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(value);

/** A gigabyte is 1024 megabytes, as the system's own monitor has it. */
export const formatMemory = (kb: number): string => {
    if (kb < 100 * KB_PER_MB) {
        return `${number(kb / KB_PER_MB, 0)} MB`;
    }

    const gb = kb / KB_PER_GB;

    return `${number(gb, gb < 100 ? 1 : 0)} GB`;
};

/** A share of the whole computer. Cut, never rounded up: an idle agent reads 0 %. */
export const formatShare = (share: number): string => {
    const digits = share < 0.0995 ? 1 : 0;
    const step = 10 ** digits;

    return `${number(Math.floor(share * 100 * step + 1e-9) / step, digits)} %`;
};

const TIME = { hour: "2-digit", minute: "2-digit" } as const;

/** From when to when, with the day unless it is today; `now` in place of an end that has not come. */
export const formatWhen = ({ from, to }: { from: number; to?: number }, today: Date, now: string): string => {
    const start = new Date(from);
    const day = start.toDateString() === today.toDateString() ? "" : `${start.toLocaleDateString(undefined, { day: "numeric", month: "short", weekday: "short" })}, `;

    return `${day}${start.toLocaleTimeString(undefined, TIME)} – ${to === undefined ? now : new Date(to).toLocaleTimeString(undefined, TIME)}`;
};

/** Small print, still 4.5:1 on paper. */
export const QUIET = { color: COLORS.quiet, fontSize: 12 } as const;
