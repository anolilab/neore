/**
 * Tells the account this computer is paired with what Claude Code and Codex used here, while the person has that switched on in the device window
 * (`docs/agents/agent-usage.md`; the backend's half: `backend/lunora/agent-usage/AGENTS.md`).
 *
 * The consent is the core's: `since` is there only while the switch is on, and the core refuses to read a log or to sign a row without it. This file says
 * when to read and which days, and passes on what the core counted. Nothing here words a row, and no log line names more than a fixed word or a status.
 *
 * **A switch-off always reaches the backend.** The core keeps each deletion the backend has not confirmed (`owed`), under this pairing or an earlier one,
 * over restarts. It is asked for until the backend says `cleared: true` or proves that the computer was removed, and nothing is told meanwhile.
 */
import { answerFields, postSigned, provesRemoval } from "../acp/signed-post";
import type { DeviceCore } from "../device/types";
import type { CutDay } from "./days";
import { cutDays, dayOf, isZone } from "./days";
import { Due } from "./due";
import type { Progress, SwitchedOn } from "./progress";
import type { AgentUsageTrouble } from "./trouble";
import { ReportFailedError } from "./trouble";
import { ReportWithdrawnError } from "./withdrawn";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** After the app started: a person who just opened it wants to work with it. */
const START_MS = 2 * MINUTE_MS;
const POST_MS = 60_000;

/** The backend's limits for one post (`agent-usage/post.ts`). */
const DAYS_PER_POST = 31;
const ROWS_PER_POST = 500;

/** What the core says of the switch (`engine/agent_usage.rs`). */
interface Status {
    deviceId: string | null;
    owed: string[];
    since: number | null;
}

/** A day as the core counted it. Its rows are the core's and pass through unread. */
interface CountedDay {
    date: string;
    rows: unknown[];
}

interface Counted {
    days: CountedDay[];
    unreadFiles: number;
    unreadLines: number;
}

export type AgentUsageCore = Pick<
    DeviceCore,
    "agentUsageCancel" | "agentUsageRead" | "agentUsageSettled" | "agentUsageStatus" | "agentUsageUnsettled" | "removalNoticeHolds" | "signAgentUsage"
>;

/** What the device window shows beside the switch. */
export interface AgentUsageView {
    /** The backend has not confirmed yet that what this computer sent is deleted. */
    isDeleting: boolean;
    /** The switch, as the core has it. */
    isOn: boolean;
    isRunning: boolean;
    sentAt?: number;
    trouble?: AgentUsageTrouble;
    unreadFiles: number;
    unreadLines: number;
}

interface AgentUsageSenderOptions {
    /** The backend's origin. */
    backend: URL;
    core: AgentUsageCore;
    fetch?: typeof fetch;
    /** The pairing was removed from the account, or nobody can say whether it was: nothing is read. */
    isRemoved: () => boolean;
    log: (message: string) => void;
    /** The window should read the view again. */
    onChange: () => void;
    /** The backend proved that `deviceId`, this computer under this pairing or an earlier one, was removed from the account. Settles what the core owes for it. */
    onRemoved: (deviceId: string) => void;
    /** The makers' price list, or undefined while there is none: every model would be nameless then. */
    prices: () => Promise<string | undefined>;
    progress: Progress;
    /** The agents' own ids of the sessions Neore opened. */
    sessions: () => string[];
}

type Answer = { body: Record<string, unknown>; status: number };

/** Which switching on it is; nothing the core did by itself changes it. */
const keyOf = ({ deviceId, since }: Status): string => JSON.stringify([deviceId, since]);

/** What an account without a time zone has. The first post asks in it, as this computer's own zone is nobody's business; the answer names the account's. */
const FIRST_ZONE = "UTC";

/** One of the core's fixed words (`agent_usage_read`). */
const FIXED_WORD = /^[a-z_]{1,20}$/u;

export class AgentUsageSender {
    /** Ends the requests of the report under way. */
    private abort = new AbortController();

    private readonly clearing = new Due(30_000);

    private isRefused = false;

    private isStopped = false;

    private readonly issued = new Map<string, number>();

    private readonly reporting = new Due(5 * MINUTE_MS);

    private running: Promise<void> | undefined;

    /** What was told of each day in this run: a day whose logs did not change is not sent again. */
    private readonly told = new Map<string, string>();

    private timer: ReturnType<typeof setTimeout> | undefined;

    private trouble: AgentUsageTrouble | undefined;

    /** The switching on the waits and the trouble above are about. */
    private under: string | undefined;

    public constructor(private readonly options: AgentUsageSenderOptions) {}

    /** The app started. What is owed goes at once, the first report a little later. */
    public start(): void {
        this.under = keyOf(this.status());
        this.clearing.worked(0);
        this.reporting.worked(START_MS);
        this.schedule();
    }

    /** The settings or the pairing changed. */
    public changed(): void {
        const key = keyOf(this.status());

        if (key === this.under) {
            return;
        }

        this.under = key;
        this.abort.abort();
        this.abort = new AbortController();
        this.isRefused = false;
        this.told.clear();
        this.trouble = undefined;
        this.clearing.worked(0);
        this.reporting.worked(0);
        this.options.onChange();
        this.schedule();
    }

    /** The person pressed "now". */
    public async sendNow(): Promise<void> {
        this.isRefused = false;
        this.told.clear();
        this.clearing.worked(0);
        this.reporting.worked(0);
        await this.run();
    }

    public view(): AgentUsageView {
        const { deviceId, owed, since } = this.status();
        const told = deviceId !== null && since !== null ? this.options.progress.of({ deviceId, since }) : undefined;

        return {
            isDeleting: owed.length > 0,
            isOn: since !== null,
            isRunning: this.running !== undefined && since !== null,
            unreadFiles: told?.unreadFiles ?? 0,
            unreadLines: told?.unreadLines ?? 0,
            ...told?.sentAt !== undefined && { sentAt: told.sentAt },
            ...since !== null && this.trouble !== undefined && { trouble: this.trouble },
        };
    }

    /** The app quits. What is owed is in the core's settings. */
    public stop(): void {
        this.isStopped = true;
        clearTimeout(this.timer);
        this.abort.abort();
        this.options.core.agentUsageCancel();
    }

    private status(): Status {
        return JSON.parse(this.options.core.agentUsageStatus()) as Status;
    }

    private schedule(): void {
        clearTimeout(this.timer);

        if (this.isStopped) {
            return;
        }

        const { deviceId, owed, since } = this.status();

        // Owed since the last one was confirmed, which may have been under way.
        if (owed.length > 0 && this.clearing.wait === Infinity) {
            this.clearing.worked(0);
        }

        // Nothing is told of a computer that owes a deletion, so its report does not come due before that is confirmed.
        const isTelling = since !== null && deviceId !== null && !owed.includes(deviceId) && !this.isRefused;
        const wait = Math.min(owed.length > 0 ? this.clearing.wait : Infinity, isTelling ? this.reporting.wait : Infinity);

        if (wait === Infinity) {
            return;
        }

        this.timer = setTimeout(async () => await this.run(), Math.ceil(wait));
        this.timer.unref();
    }

    /** One run at a time. A change that comes while one goes on is seen as it ends. */
    private async run(): Promise<void> {
        if (this.running !== undefined) {
            await this.running;

            return;
        }

        this.running = this.work();

        try {
            await this.running;
        } finally {
            this.running = undefined;
            this.options.onChange();
            this.schedule();
        }
    }

    private async work(): Promise<void> {
        clearTimeout(this.timer);
        this.options.onChange();

        try {
            await this.clearOwed();
            await this.report();
        } catch (error) {
            // Whatever it is, it is no reason to leave a deletion unsent.
            this.options.log(`agent usage: failed (${error instanceof Error ? error.name : "unknown"})`);
            this.clearing.failed();
            this.reporting.failed();
        }
    }

    /** Asks the backend to delete what this computer sent, under this pairing and earlier ones. */
    private async clearOwed(): Promise<void> {
        const { owed } = this.status();

        if (owed.length === 0 || this.clearing.wait > 0) {
            return;
        }

        let isLeft = false;

        for (const deviceId of owed) {
            // eslint-disable-next-line no-await-in-loop -- one request after the other
            isLeft = !await this.clear(deviceId) || isLeft;
        }

        if (isLeft) {
            this.clearing.failed();
        } else {
            this.clearing.worked(Infinity);
        }
    }

    /** Whether nothing is owed for `deviceId` any more. */
    private async clear(deviceId: string): Promise<boolean> {
        const { core, log, onRemoved } = this.options;
        /** Whether the backend answered as for a computer it does not know; undefined for no answer. */
        let isUnknown: boolean | undefined;

        try {
            // Not ended by a change of the switch: a deletion is wanted whatever comes after it.
            const { body, status } = await this.post(deviceId, { op: "clear" });

            if (status === 200 && body.cleared === true) {
                core.agentUsageSettled(deviceId, false);

                return true;
            }

            if (this.isRemovalOf(deviceId, body)) {
                onRemoved(deviceId);

                return !this.status().owed.includes(deviceId);
            }

            isUnknown = status === 401 && body.error !== "device_removed";
            log(`agent usage: the deletion was not confirmed (${String(status)})`);
        } catch (error) {
            log(`agent usage: the deletion was not sent (${error instanceof Error ? error.name : "unknown"})`);
        }

        try {
            const isGivenUp = core.agentUsageUnsettled(deviceId, isUnknown);

            if (isGivenUp) {
                log("agent usage: the deletion was given up");
            }

            return isGivenUp;
        } catch {
            // The core's settings could not be written: it is still owed, and so are the others in the list.
            return false;
        }
    }

    private async report(): Promise<void> {
        const { deviceId, owed, since } = this.status();

        // What is told while a deletion is owed would go with it.
        if (since === null || deviceId === null || owed.includes(deviceId) || this.isRefused || this.isStopped || this.reporting.wait > 0) {
            return;
        }

        if (this.options.isRemoved()) {
            this.reporting.failed();

            return;
        }

        const { signal } = this.abort;

        try {
            await this.tell({ deviceId, since }, signal);
            this.trouble = undefined;
            this.reporting.worked(HOUR_MS);
        } catch (error) {
            // Switched off or paired anew meanwhile: what comes next is due already.
            if (error instanceof ReportWithdrawnError || signal.aborted) {
                return;
            }

            this.trouble = error instanceof ReportFailedError ? error.kind : "send";
            this.reporting.failed();
            this.options.log(`agent usage: not told (${error instanceof ReportFailedError ? error.message : "no answer"})`);
        }
    }

    /** Reads what is due and tells of it. The time zone of the account is learned from the answers, and then the days are cut anew. */
    private async tell(on: SwitchedOn, signal: AbortSignal): Promise<void> {
        const { progress } = this.options;
        /** The zone was asked for, months were read, and the zone may change once more. */
        const MOST_READINGS = 4;

        for (let reading = 0; reading < MOST_READINGS; reading += 1) {
            const { zone: known } = progress.of(on);
            const zone = known ?? FIRST_ZONE;
            const today = dayOf(Date.now(), zone);

            progress.open(on, today);

            // eslint-disable-next-line no-await-in-loop -- each reading depends on the answer to the last
            const outcome = await this.tellDays(on, { days: cutDays(progress.plan(on, today), zone), today, zone }, signal);

            if (outcome === "done" && known !== undefined) {
                return;
            }
        }

        throw new ReportFailedError("send", "the time zone did not settle");
    }

    private async tellDays(on: SwitchedOn, { days, today, zone }: { days: CutDay[]; today: string; zone: string }, signal: AbortSignal): Promise<"cut anew" | "done"> {
        const { progress } = this.options;
        const counted = await this.count(on, days, signal);
        const news = counted.days.filter(
            ({ date, rows }) => (rows.length > 0 || progress.tellsEmpty(on, date, today)) && this.told.get(date) !== JSON.stringify(rows),
        );
        const settled = counted.days.filter((day) => !news.includes(day));

        progress.settled(on, settled.map(({ date }) => date), counted);

        // The newest first: that is what the person looks for.
        const parts = partsOf(news.toReversed());

        for (const [index, part] of parts.entries()) {
            // eslint-disable-next-line no-await-in-loop -- signed one after the other, each after the answer to the last
            const { body, status } = await this.post(on.deviceId, { days: part, op: "days", timeZone: zone }, signal);

            this.assertWanted(on, signal);

            if (status === 409 && body.error === "time_zone" && isZone(body.timeZone) && body.timeZone !== zone) {
                this.told.clear();
                progress.moved(on, body.timeZone, dayOf(Date.now(), body.timeZone));

                return "cut anew";
            }

            if (status !== 200 || body.stored !== true) {
                throw this.refusalOf(on.deviceId, status, body);
            }

            const left = parts.slice(index + 1).flat();

            progress.accepted(on, { days: part.map(({ date }) => date), left: left.map(({ date }) => date), today, zone }, Date.now());

            for (const { date, rows } of part) {
                this.told.set(date, JSON.stringify(rows));
            }

            this.options.onChange();
        }

        return "done";
    }

    private refusalOf(deviceId: string, status: number, body: Record<string, unknown>): Error {
        if (this.isRemovalOf(deviceId, body)) {
            this.options.onRemoved(deviceId);

            return new ReportWithdrawnError();
        }

        // The backend takes nothing from this computer, whatever is sent. Not `access_refused`: that is where the person is now.
        if (status === 403 && body.error === "refused") {
            this.isRefused = true;

            return new ReportFailedError("refused", "refused");
        }

        return new ReportFailedError("send", String(status));
    }

    private async count(on: SwitchedOn, days: CutDay[], signal: AbortSignal): Promise<Counted> {
        const prices = await this.options.prices();

        if (prices === undefined) {
            throw new ReportFailedError("prices", "no price list");
        }

        this.assertWanted(on, signal);

        try {
            const request = JSON.stringify({ days, neoreSessions: this.options.sessions(), prices });

            return JSON.parse(await this.options.core.agentUsageRead(request)) as Counted;
        } catch (error) {
            this.assertWanted(on, signal);

            // One of the core's fixed words (`agent_usage_read`).
            throw new ReportFailedError("read", error instanceof Error && FIXED_WORD.test(error.message) ? error.message : "failed");
        }
    }

    /** Asked again after every wait: the switch or the pairing may be another by now. */
    private assertWanted({ deviceId, since }: SwitchedOn, signal: AbortSignal): void {
        const now = this.status();

        if (signal.aborted || this.isStopped || now.since !== since || now.deviceId !== deviceId) {
            throw new ReportWithdrawnError();
        }
    }

    private async post(deviceId: string, claims: { days: CountedDay[]; op: "days"; timeZone: string } | { op: "clear" }, signal?: AbortSignal): Promise<Answer> {
        // The backend orders the posts of a computer by this, and two in one millisecond are two.
        const issuedAt = Math.max(Date.now(), (this.issued.get(deviceId) ?? 0) + 1);
        const payload = JSON.stringify({ ...claims, deviceId, issuedAt, kind: "agent_usage", v: 1 });
        const answer = await this.send("hosts/agent-usage", payload, signal);

        // Only the ingest tells a computer that it was removed. It judges the signature after it looked for the computer, so any post of this one does.
        if (answer.status === 401) {
            return await this.send("hosts/ingest", payload, signal);
        }

        // A time the backend refused binds nobody: this computer's clock may have been days ahead and is right again.
        this.issued.set(deviceId, issuedAt);

        return answer;
    }

    private async send(route: string, payload: string, signal: AbortSignal | undefined): Promise<Answer> {
        const { backend, core, fetch: ask = fetch } = this.options;
        const response = await postSigned(
            {
                fetch: async (url, init) => await ask(url, { ...init, ...signal !== undefined && { signal: AbortSignal.any([signal, ...init?.signal ? [init.signal] : []]) } }),
                sign: (text) => core.signAgentUsage(text),
            },
            new URL(route, backend),
            payload,
            POST_MS,
        );

        return { body: await answerFields(response), status: response.status };
    }

    private isRemovalOf(deviceId: string, answer: Record<string, unknown>): boolean {
        return provesRemoval(answer, deviceId, (...notice) => this.options.core.removalNoticeHolds(...notice));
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
