/**
 * Which days this computer has told of, so that none is told of twice without need: the agents delete their old logs, and an old day read again would replace
 * right numbers with lower ones. Belongs to one switching on (`since`): what was kept for another one, or for another pairing, is not used.
 */
import { isRecord } from "../acp/signed-post";
import { StateFile } from "../state-file";
import { addDays, daysBetween, isZone } from "./days";

/** How far the first report goes back. */
const FIRST_DAYS = 90;
/** The days told of again after a change of the time zone, also the empty ones. The backend takes no older empty day. */
const AGAIN_DAYS = 14;

const DAY = /^20\d{2}-\d{2}-\d{2}$/u;

const daysOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((day): day is string => typeof day === "string" && DAY.test(day)) : []);

const readTime = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

const countOf = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);

/** No day before this one is told of. */
const oldestOf = (today: string): string => addDays(today, 1 - FIRST_DAYS);

/** Which switching on it is: the pairing and the time of the click. */
export interface SwitchedOn {
    deviceId: string;
    since: number;
}

interface Told {
    /** Days to tell of also when they are empty: they were cut in another time zone before. */
    again: string[];
    /** The newest day told of, which was not over yet then. After a first report that ended with the name of the time zone, the day it came to: the days from there on are due. */
    lastDay?: string;
    sentAt?: number;
    unreadFiles: number;
    unreadLines: number;
    /** Days before yesterday still to tell of. */
    unsent: string[];
    /** The account's time zone, once the backend has taken a day cut in it or named it. */
    zone?: string;
}

const NOTHING_TOLD: Told = { again: [], unreadFiles: 0, unreadLines: 0, unsent: [] };

export class Progress {
    private readonly file: StateFile;

    private told: Told;

    private readonly on: Partial<SwitchedOn>;

    /** When it was found damaged: nobody knows which days were told of under a switching on from before that. */
    private readonly lostAt?: number;

    public constructor(path: string) {
        this.file = new StateFile(path);

        const stored: unknown = JSON.parse(this.file.text ?? "{}");
        const { again, deviceId, lastDay, lostAt, sentAt, since, unreadFiles, unreadLines, unsent, zone } = isRecord(stored) ? stored : {};

        this.lostAt = this.file.isLost ? Date.now() : readTime(lostAt);
        this.on = { ...typeof deviceId === "string" && { deviceId }, ...typeof since === "number" && { since } };
        this.told = {
            again: daysOf(again),
            unreadFiles: countOf(unreadFiles),
            unreadLines: countOf(unreadLines),
            unsent: daysOf(unsent),
            ...typeof lastDay === "string" && DAY.test(lastDay) && { lastDay },
            ...typeof sentAt === "number" && { sentAt },
            ...isZone(zone) && { zone },
        };
    }

    /** What is told of so far under this switching on. */
    public of(on: SwitchedOn): Readonly<Told> {
        return this.isFor(on) ? this.told : NOTHING_TOLD;
    }

    /**
     * The days to read, oldest first: today and yesterday, those before that were never told of, and the last one told of, whose rest is missing. The first
     * time, before the time zone is known, today alone: the answer names the zone, and months are then read once and not twice.
     */
    public plan(on: SwitchedOn, today: string): string[] {
        const told = this.of(on);

        if (told.zone === undefined) {
            return [today];
        }

        const yesterday = addDays(today, -1);

        return [...new Set([...told.unsent, today, yesterday])].filter((day) => day <= today && day >= oldestOf(today)).toSorted((a, b) => a.localeCompare(b));
    }

    /** Whether a day is told of although nothing was found: only one the backend may hold rows of that are wrong now. */
    public tellsEmpty(on: SwitchedOn, day: string, today: string): boolean {
        return day >= addDays(today, -1) || (this.of(on).again.includes(day) && day >= addDays(today, 1 - AGAIN_DAYS));
    }

    /** Adds the days that went by since the last report. Before every reading. */
    public open(on: SwitchedOn, today: string): void {
        const told = this.of(on);
        const { lastDay, zone } = told;
        const yesterday = addDays(today, -1);

        if (zone === undefined || lastDay === undefined || lastDay >= yesterday) {
            return;
        }

        // The last day told of was told of in part. When it is old its logs may be gone, and what the backend has of it stays.
        const from = lastDay > addDays(today, -AGAIN_DAYS) ? lastDay : addDays(lastDay, 1);
        const missed = daysBetween(from, addDays(today, -2)).filter((day) => day >= oldestOf(today));

        this.save(on, { ...told, unsent: [...new Set([...told.unsent, ...missed])] });
    }

    /** The backend took `days`, cut in `zone`. `left` are those of the same reading it has yet to take. */
    public accepted(on: SwitchedOn, { days, left, today, zone }: { days: ReadonlyArray<string>; left: ReadonlyArray<string>; today: string; zone: string }, at: number): void {
        const told = this.of(on);
        const due = [...told.zone === undefined ? this.firstDays(on, today) : told.unsent, ...left];

        this.save(on, {
            ...told,
            again: told.again.filter((day) => !days.includes(day)),
            sentAt: at,
            unsent: [...new Set(due)].filter((day) => !days.includes(day) && day >= oldestOf(today)),
            zone,
            // Only a report that reached today closes the gap before it.
            ...days.includes(today) && { lastDay: today },
        });
    }

    /** Nothing is to be told of these days. Also shows, before a day leaves, that what is told can be kept here. */
    public settled(on: SwitchedOn, days: ReadonlyArray<string>, unread: { unreadFiles: number; unreadLines: number }): void {
        const told = this.of(on);

        this.save(on, { ...told, ...unread, again: told.again.filter((day) => !days.includes(day)), unsent: told.unsent.filter((day) => !days.includes(day)) });
    }

    /** The account's days are cut in `zone`: the last days are told of again in it, and older ones stay as they are. */
    public moved(on: SwitchedOn, zone: string, today: string): void {
        const told = this.of(on);

        // Nothing was taken yet, so nothing is wrong. Today is noted too: nobody asks for it by itself when the next report is days away.
        if (told.zone === undefined) {
            this.save(on, { ...told, lastDay: today, unsent: [...this.firstDays(on, today), today], zone });

            return;
        }

        const again = daysBetween(addDays(today, 1 - AGAIN_DAYS), today);

        this.save(on, { ...told, again, unsent: [...new Set([...told.unsent, ...again])], zone });
    }

    private firstDays({ since }: SwitchedOn, today: string): string[] {
        return daysBetween(this.lostAt !== undefined && since <= this.lostAt ? addDays(today, 1 - AGAIN_DAYS) : oldestOf(today), addDays(today, -1));
    }

    private isFor({ deviceId, since }: SwitchedOn): boolean {
        return this.on.deviceId === deviceId && this.on.since === since;
    }

    /** Throws when it cannot be written: a day must not leave the computer that nobody will know of. */
    private save(on: SwitchedOn, told: Told): void {
        this.file.write(JSON.stringify({ ...on, ...told, lostAt: this.lostAt }));
        Object.assign(this.on, on);
        this.told = told;
    }
}
