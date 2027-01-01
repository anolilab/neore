/**
 * Tells the account this computer is paired with what coding agents used here, while the person has that switched on in the device window
 * (`docs/agents/agent-usage.md`; the backend's half: `backend/lunora/agent-usage/AGENTS.md`).
 *
 * The consent is the core's: `sources` holds what is ticked while the switch is on, and the core refuses to read a log or to sign a row of anything else. This
 * file says when to read and which days, and passes on what the core counted. Nothing here words a row, and no log line names more than a fixed word or a status.
 *
 * **Each source is told of on its own**, in posts, days and waits of its own. So a new tick sends its 90 days and no old day of the others, and a backend that
 * does not know an agent yet refuses that agent's posts alone; they are tried again later.
 *
 * **A switch-off always reaches the backend.** The core keeps each deletion the backend has not confirmed (`owed`), under this pairing or an earlier one,
 * over restarts. It is asked for until the backend says `cleared: true` or proves that the computer was removed, and nothing is told meanwhile.
 *
 * **Deletions and reports have a lane each**, since the first reading of an agent's logs can take 20 minutes and no deletion waits for that. Only their posts go
 * one after the other: the backend orders them by the time they were signed.
 */
import { answerFields, postSigned, provesRemoval } from "../acp/signed-post";
import type { DeviceCore } from "../device/types";
import { Due } from "./due";
import { Lane } from "./lane";
import type { Progress } from "./progress";
import type { Answer, Claims, SourceReportOptions, SourceView } from "./source-report";
import { SourceReport } from "./source-report";
import type { UsageSource } from "./sources";
import { SOURCE_AGENTS, USAGE_SOURCES } from "./sources";
import type { Owed, Status } from "./status";
import { statusOf } from "./status";
import { ReportFailedError } from "./trouble";
import { ReportWithdrawnError } from "./withdrawn";

const MINUTE_MS = 60_000;
/** After the app started: a person who just opened it wants to work with it. */
const START_MS = 2 * MINUTE_MS;
const POST_MS = 60_000;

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
    sources: SourceView[];
}

interface AgentUsageSenderOptions extends Omit<SourceReportOptions, "core" | "post" | "refusalOf"> {
    /** The backend's origin. */
    backend: URL;
    core: AgentUsageCore;
    fetch?: typeof fetch;
    /** The backend proved that `deviceId`, this computer under this pairing or an earlier one, was removed from the account. Settles what the core owes for it. */
    onRemoved: (deviceId: string) => void;
    progress: Readonly<Record<UsageSource, Progress>>;
}

export class AgentUsageSender {
    private readonly clearing = new Due(30_000);

    private readonly deletions = new Lane({
        // What was owed may have been all that held a report up.
        onEnd: () => this.ended(),
        wait: () => this.clearingWait(),
        work: async () => await this.attempt(async () => await this.clearOwed(), () => this.clearing.failed()),
    });

    private isRefused = false;

    private readonly issued = new Map<string, number>();

    /** The post under way, or the last one. */
    private posting: Promise<unknown> = Promise.resolve();

    private readonly reports: SourceReport[];

    private readonly telling = new Lane({
        onEnd: () => this.ended(),
        wait: () => {
            const status = this.status();

            return this.isRefused ? Infinity : Math.min(...this.reports.map((report) => report.waitOf(status)));
        },
        work: async () => {
            this.options.onChange();

            for (const report of this.reports) {
                if (!this.isRefused) {
                    // eslint-disable-next-line no-await-in-loop -- one reading of the disk at a time
                    await this.attempt(async () => await report.run(), () => report.failed());
                }
            }
        },
    });

    public constructor(private readonly options: AgentUsageSenderOptions) {
        const shared: SourceReportOptions = {
            ...options,
            post: async (...post) => await this.post(...post),
            refusalOf: (...answer) => this.refusalOf(...answer),
        };

        this.reports = USAGE_SOURCES.map((source) => new SourceReport(source, options.progress[source], shared));
    }

    /** The app started. What is owed goes at once, the first reports a little later. */
    public start(): void {
        const status = this.status();

        for (const report of this.reports) {
            report.restart(status, START_MS);
        }

        this.clearing.worked(0);
        this.plan();
    }

    /** The settings or the pairing changed. */
    public changed(): void {
        const status = this.status();
        const moved = this.reports.filter((report) => report.isMoved(status));

        if (moved.length === 0) {
            return;
        }

        for (const report of moved) {
            report.restart(status, 0);
        }

        this.isRefused = false;
        this.clearing.worked(0);
        this.options.onChange();
        this.plan();
    }

    /** The person pressed "now". */
    public async sendNow(): Promise<void> {
        this.isRefused = false;
        this.clearing.worked(0);

        for (const report of this.reports) {
            report.again(0);
        }

        await this.deletions.run();
        await this.telling.run();
    }

    public view(): AgentUsageView {
        const status = this.status();

        return {
            isDeleting: status.owed.length > 0,
            isOn: status.since !== null,
            isRunning: this.telling.isRunning && status.since !== null,
            sources: this.reports.map((report) => report.view(status)).filter((view) => view !== undefined),
        };
    }

    /** The app quits. What is owed is in the core's settings. */
    public stop(): void {
        this.deletions.stop();
        this.telling.stop();

        for (const report of this.reports) {
            report.stop();
        }

        this.options.core.agentUsageCancel();
    }

    private status(): Status {
        return statusOf(this.options.core);
    }

    private ended(): void {
        this.options.onChange();
        this.plan();
    }

    private plan(): void {
        this.deletions.plan();
        this.telling.plan();
    }

    private clearingWait(): number {
        if (this.status().owed.length === 0) {
            return Infinity;
        }

        // Owed since the last one was confirmed, which may have been under way.
        return this.clearing.wait === Infinity ? 0 : this.clearing.wait;
    }

    /** Whatever goes wrong in one part is no reason to leave the others out. */
    private async attempt(work: () => Promise<void>, onFailed: () => void): Promise<void> {
        try {
            await work();
        } catch (error) {
            this.options.log(`agent usage: failed (${error instanceof Error ? error.name : "unknown"})`);
            onFailed();
        }
    }

    /** Asks the backend to delete what this computer sent, under this pairing and earlier ones. */
    private async clearOwed(): Promise<void> {
        const { owed } = this.status();

        let isLeft = false;

        for (const one of owed) {
            // eslint-disable-next-line no-await-in-loop -- one request after the other
            isLeft = !await this.clear(one) || isLeft;
        }

        if (isLeft) {
            this.clearing.failed();
        } else {
            this.clearing.worked(Infinity);
        }
    }

    private isOwed({ deviceId, source }: Owed): boolean {
        return this.status().owed.some((one) => one.deviceId === deviceId && one.source === source);
    }

    /** Whether `owed` is owed no more. */
    private async clear(owed: Owed): Promise<boolean> {
        const { core, log, onRemoved } = this.options;
        const { deviceId, source } = owed;

        // The answer to another one of this computer may have ended this one too.
        if (!this.isOwed(owed)) {
            return true;
        }

        /** Whether the backend answered as for a computer it does not know; undefined for no answer. */
        let isUnknown: boolean | undefined;

        try {
            // Not ended by a change of the switch: a deletion is wanted whatever comes after it.
            const { body, status } = await this.post(deviceId, { op: "clear", ...source !== null && { agents: SOURCE_AGENTS[source] } });

            if (status === 200 && body.cleared === true) {
                core.agentUsageSettled(deviceId, source, false);

                return true;
            }

            if (this.isRemovalOf(deviceId, body)) {
                onRemoved(deviceId);

                return !this.isOwed(owed);
            }

            isUnknown = status === 401 && body.error !== "device_removed";
            log(`agent usage: the deletion was not confirmed (${String(status)})`);
        } catch (error) {
            log(`agent usage: the deletion was not sent (${error instanceof Error ? error.name : "unknown"})`);
        }

        try {
            const isGivenUp = core.agentUsageUnsettled(deviceId, source, isUnknown);

            if (isGivenUp) {
                log("agent usage: the deletion was given up");
            }

            return isGivenUp;
        } catch {
            // The core's settings could not be written: it is still owed, and so are the others in the list.
            return false;
        }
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

    /** Sends one post once the last has its answer, and signs it only then. */
    private async post(deviceId: string, claims: Claims, signal?: AbortSignal): Promise<Answer> {
        const last = this.posting;
        const answer = (async () => {
            await last;

            return await this.postNow(deviceId, claims, signal);
        })();

        // The next one waits for it, whatever becomes of it.
        this.posting = Promise.allSettled([answer]);

        return await answer;
    }

    private async postNow(deviceId: string, claims: Claims, signal: AbortSignal | undefined): Promise<Answer> {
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
