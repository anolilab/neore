/** The telling of one source (`sources.ts`): which days are due, what the core counts in them, and what became of it. When it is asked is `sender.ts`'s. */
import type { DeviceCore } from "../device/types";
import type { CutDay } from "./days";
import { cutDays, dayOf, isZone } from "./days";
import { Due } from "./due";
import type { Progress, SwitchedOn } from "./progress";
import type { UsageSource } from "./sources";
import { SOURCE_AGENTS } from "./sources";
import type { Status } from "./status";
import { isOwing, keyOf, statusOf } from "./status";
import type { AgentUsageTrouble } from "./trouble";
import { ReportFailedError } from "./trouble";
import { ReportWithdrawnError } from "./withdrawn";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The backend's limits for one post (`agent-usage/post.ts`). */
const DAYS_PER_POST = 31;
const ROWS_PER_POST = 500;

/** What an account without a time zone has. The first post asks in it, as this computer's own zone is nobody's business; the answer names the account's. */
const FIRST_ZONE = "UTC";

/** One of the core's fixed words (`agent_usage_read`). */
const FIXED_WORD = /^[a-z_]{1,20}$/u;

/** A day as the core counted it. Its rows are the core's and pass through unread. */
interface CountedDay {
    date: string;
    rows: unknown[];
}

interface Counted {
    days: CountedDay[];
    /** Then there are no days: without the database they would look empty. */
    isDatabaseUnread: boolean;
    unreadFiles: number;
    unreadLines: number;
}

/** What a post says beside whose it is. */
export type Claims = { agents?: ReadonlyArray<string>; days: CountedDay[]; op: "days"; timeZone: string } | { agents?: ReadonlyArray<string>; op: "clear" };

export type Answer = { body: Record<string, unknown>; status: number };

/** How it goes with one source that is ticked. */
export interface SourceView {
    sentAt?: number;
    source: UsageSource;
    trouble?: AgentUsageTrouble;
    unreadFiles: number;
    unreadLines: number;
}

export interface SourceReportOptions {
    core: Pick<DeviceCore, "agentUsageRead" | "agentUsageStatus">;
    /** The pairing was removed from the account, or nobody can say whether it was: nothing is read. */
    isRemoved: () => boolean;
    log: (message: string) => void;
    /** The window should read the view again. */
    onChange: () => void;
    post: (deviceId: string, claims: Claims, signal: AbortSignal) => Promise<Answer>;
    /** The makers' price list, or undefined while there is none: every model would be nameless then. */
    prices: () => Promise<string | undefined>;
    /** What an answer that took nothing means. */
    refusalOf: (deviceId: string, status: number, body: Record<string, unknown>) => Error;
    /** The agents' own ids of the sessions Neore opened. */
    sessions: () => string[];
}

/** One report: which ticking it is for, and what ends it. */
interface Telling {
    on: SwitchedOn;
    signal: AbortSignal;
}

export class SourceReport {
    /** Ends the report under way. */
    private abort = new AbortController();

    private readonly due = new Due(5 * MINUTE_MS);

    /** What was told of each day: a day whose logs did not change is not sent again. */
    private readonly told = new Map<string, string>();

    private trouble: AgentUsageTrouble | undefined;

    /** The ticking the rest is about. */
    private under: string | undefined;

    public constructor(
        private readonly source: UsageSource,
        private readonly progress: Progress,
        private readonly options: SourceReportOptions,
    ) {}

    public isMoved(status: Status): boolean {
        return keyOf(status, this.source) !== this.under;
    }

    /** Begins anew for the ticking of `status`, in `wait` milliseconds. */
    public restart(status: Status, wait: number): void {
        this.under = keyOf(status, this.source);
        this.abort.abort();
        this.abort = new AbortController();
        this.trouble = undefined;
        this.again(wait);
    }

    /** Due in `wait` milliseconds, also with the days that did not change. */
    public again(wait: number): void {
        this.told.clear();
        this.due.worked(wait);
    }

    /** Something broke outside the report itself: tried again later. */
    public failed(): void {
        this.due.failed();
    }

    public stop(): void {
        this.abort.abort();
    }

    /** In how many milliseconds it is due; `Infinity` while it may not be told of. */
    public waitOf(status: Status): number {
        return this.ticking(status) === undefined ? Infinity : this.due.wait;
    }

    /** `undefined` while it is not ticked. */
    public view({ deviceId, sources }: Status): SourceView | undefined {
        const since = sources[this.source];

        if (deviceId === null || since === undefined) {
            return undefined;
        }

        const { sentAt, unreadFiles, unreadLines } = this.progress.of({ deviceId, since });

        return {
            source: this.source,
            unreadFiles,
            unreadLines,
            ...sentAt !== undefined && { sentAt },
            ...this.trouble !== undefined && { trouble: this.trouble },
        };
    }

    /** Tells of what is due, if it is. */
    public async run(): Promise<void> {
        const on = this.ticking(statusOf(this.options.core));
        const { signal } = this.abort;

        if (on === undefined || signal.aborted || this.due.wait > 0) {
            return;
        }

        if (this.options.isRemoved()) {
            this.due.failed();

            return;
        }

        try {
            await this.tell({ on, signal });
            this.trouble = undefined;
            this.due.worked(HOUR_MS);
        } catch (error) {
            // Taken off or paired anew meanwhile: what comes next is due already.
            if (error instanceof ReportWithdrawnError || signal.aborted) {
                return;
            }

            this.trouble = error instanceof ReportFailedError ? error.kind : "send";
            this.due.failed();
            this.options.log(`agent usage: not told (${error instanceof ReportFailedError ? error.message : "no answer"})`);
        }
    }

    /** The ticking to tell of. None while a deletion is owed for it: what is told meanwhile would go with that. */
    private ticking(status: Status): SwitchedOn | undefined {
        const { deviceId, sources } = status;
        const since = sources[this.source];

        return since === undefined || deviceId === null || isOwing(status, this.source) ? undefined : { deviceId, since };
    }

    /** Reads what is due and tells of it. The time zone of the account is learned from the answers, and then the days are cut anew. */
    private async tell(telling: Telling): Promise<void> {
        const { progress } = this;
        const { on } = telling;
        /** The zone was asked for, months were read, and the zone may change once more. */
        const MOST_READINGS = 4;

        for (let reading = 0; reading < MOST_READINGS; reading += 1) {
            const { zone: known } = progress.of(on);
            const zone = known ?? FIRST_ZONE;
            const today = dayOf(Date.now(), zone);

            progress.open(on, today);

            // eslint-disable-next-line no-await-in-loop -- each reading depends on the answer to the last
            const outcome = await this.tellDays(telling, { days: cutDays(progress.plan(on, today), zone), today, zone });

            if (outcome === "done" && known !== undefined) {
                return;
            }
        }

        throw new ReportFailedError("send", "the time zone did not settle");
    }

    private async tellDays(telling: Telling, { days, today, zone }: { days: CutDay[]; today: string; zone: string }): Promise<"cut anew" | "done"> {
        const { progress, source, told } = this;
        const { on, signal } = telling;
        const counted = await this.count(telling, days);

        if (counted.isDatabaseUnread) {
            progress.settled(on, [], counted);

            throw new ReportFailedError("unread", "unread");
        }

        const news = counted.days.filter(({ date, rows }) => (rows.length > 0 || progress.tellsEmpty(on, date, today)) && told.get(date) !== JSON.stringify(rows));
        const settled = counted.days.filter((day) => !news.includes(day));

        progress.settled(on, settled.map(({ date }) => date), counted);

        // The newest first: that is what the person looks for.
        const parts = partsOf(news.toReversed());
        // A backend from before there were other agents knows no `agents`, and takes a post without them for these two.
        const agents = source === "claude_codex" ? undefined : SOURCE_AGENTS[source];

        for (const [index, part] of parts.entries()) {
            // eslint-disable-next-line no-await-in-loop -- signed one after the other, each after the answer to the last
            const { body, status } = await this.options.post(on.deviceId, { days: part, op: "days", timeZone: zone, ...agents !== undefined && { agents } }, signal);

            this.assertWanted(telling);

            if (status === 409 && body.error === "time_zone" && isZone(body.timeZone) && body.timeZone !== zone) {
                told.clear();
                progress.moved(on, body.timeZone, dayOf(Date.now(), body.timeZone));

                return "cut anew";
            }

            if (status !== 200 || body.stored !== true) {
                throw this.options.refusalOf(on.deviceId, status, body);
            }

            const left = parts.slice(index + 1).flat();

            progress.accepted(on, { days: part.map(({ date }) => date), left: left.map(({ date }) => date), today, zone }, Date.now());

            for (const { date, rows } of part) {
                told.set(date, JSON.stringify(rows));
            }

            this.options.onChange();
        }

        return "done";
    }

    private async count(telling: Telling, days: CutDay[]): Promise<Counted> {
        const prices = await this.options.prices();

        if (prices === undefined) {
            throw new ReportFailedError("prices", "no price list");
        }

        this.assertWanted(telling);

        try {
            const request = JSON.stringify({ days, neoreSessions: this.options.sessions(), prices, source: this.source });

            return JSON.parse(await this.options.core.agentUsageRead(request)) as Counted;
        } catch (error) {
            this.assertWanted(telling);

            // One of the core's fixed words (`agent_usage_read`).
            throw new ReportFailedError("read", error instanceof Error && FIXED_WORD.test(error.message) ? error.message : "failed");
        }
    }

    /** Asked again after every wait: the tick or the pairing may be another by now. */
    private assertWanted({ on: { deviceId, since }, signal }: Telling): void {
        const now = statusOf(this.options.core);

        if (signal.aborted || now.sources[this.source] !== since || now.deviceId !== deviceId) {
            throw new ReportWithdrawnError();
        }
    }
}

/** `days` in posts the backend takes. */
const partsOf = (days: ReadonlyArray<CountedDay>): CountedDay[][] => {
    const parts: CountedDay[][] = [];
    let rows = 0;

    for (const day of days) {
        const last = parts.at(-1);

        if (last === undefined || last.length === DAYS_PER_POST || rows + day.rows.length > ROWS_PER_POST) {
            parts.push([day]);
            rows = day.rows.length;
        } else {
            last.push(day);
            rows += day.rows.length;
        }
    }

    return parts;
};
