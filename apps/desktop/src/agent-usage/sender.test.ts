import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addDays, daysBetween } from "./days";
import { Progress } from "./progress";
import type { AgentUsageCore } from "./sender";
import { AgentUsageSender } from "./sender";
import type { UsageSource } from "./sources";
import { bySource, progressFileOf, SOURCE_AGENTS, USAGE_SOURCES } from "./sources";
import type { Owed } from "./status";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TODAY = "2026-12-30";

interface Post {
    agents?: string[];
    days?: { date: string; rows: unknown[] }[];
    deviceId: string;
    issuedAt: number;
    op: "clear" | "days";
    timeZone?: string;
}

/** The core as far as the switch goes: it reads and signs what the real one would (`engine/agent_usage.rs`). */
class FakeCore implements AgentUsageCore {
    /** A reading of these waits until it is cancelled. */
    public held: ReadonlyArray<UsageSource> = [];

    /** The answers in the logs of Claude Code and Codex, by day. */
    public logs = new Map<string, number>();

    public pisLogs = new Map<string, number>();

    public openCodesDatabase: Map<string, number> | "unreadable" = new Map<string, number>();

    /** The limits of a deletion are the core's. */
    public isGivingUp = false;

    public owed: Owed[] = [];

    /** What was asked to be read of Claude Code and Codex, the days of each reading. */
    public readings: string[][] = [];

    public pisReadings: string[][] = [];

    public openCodesReadings: string[][] = [];

    /** The source whose reading waits now. */
    public reading: UsageSource | undefined;

    /** What the backend signs a removal with. */
    public secret = "good";

    public since: number | null = null;

    public sources: Partial<Record<UsageSource, number>> = {};

    /** What each answer to a deletion was told as. */
    public unsettled: [deviceId: string, source: UsageSource | null, isUnknown: boolean | undefined][] = [];

    private endReading: (() => void) | undefined;

    public constructor(public deviceId: string | null = "dev1") {}

    public agentUsageCancel(): void {
        this.endReading?.();
    }

    public async agentUsageRead(request: string): Promise<string> {
        const { days, source } = JSON.parse(request) as { days: { key: string }[]; source: UsageSource };

        if (this.sources[source] === undefined) {
            throw new Error("off");
        }

        const logs = { claude_codex: this.logs, opencode: this.openCodesDatabase, pi: this.pisLogs }[source];
        const readings = { claude_codex: this.readings, opencode: this.openCodesReadings, pi: this.pisReadings }[source];

        readings.push(days.map(({ key }) => key));

        if (this.held.includes(source)) {
            this.reading = source;

            try {
                await new Promise<void>((_resolve, reject) => {
                    this.endReading = () => reject(new Error("cancelled"));
                });
            } finally {
                this.reading = undefined;
            }
        }

        if (logs === "unreadable") {
            return JSON.stringify({ days: [], isDatabaseUnread: true, unreadFiles: 1, unreadLines: 0 });
        }

        return JSON.stringify({
            days: days.map(({ key }) => { return { date: key, rows: logs.has(key) ? [{ answers: logs.get(key) }] : [] }; }),
            isDatabaseUnread: false,
            unreadFiles: 2,
            unreadLines: 1,
        });
    }

    public agentUsageSettled(deviceId: string, source: UsageSource | null, removed: boolean): void {
        this.owed = this.owed.filter((owed) => owed.deviceId !== deviceId || (!removed && owed.source !== source));

        if (removed && this.deviceId === deviceId) {
            this.since = null;
            this.sources = {};
        }
    }

    public agentUsageUnsettled(deviceId: string, source: UsageSource | null, isUnknown?: boolean): boolean {
        this.unsettled.push([deviceId, source, isUnknown]);

        if (this.isGivingUp) {
            this.owed = this.owed.filter((owed) => owed.deviceId !== deviceId || owed.source !== source);
        }

        return this.isGivingUp;
    }

    public agentUsageStatus(): string {
        return JSON.stringify({ deviceId: this.deviceId, owed: this.owed, since: this.since, sources: this.sources });
    }

    public removalNoticeHolds(deviceId: string, payload: string, signature: string): boolean {
        return payload === `removed ${deviceId}` && signature === this.secret;
    }

    public signAgentUsage(payload: string): string {
        const { agents, deviceId, op } = JSON.parse(payload) as Post;
        const source = USAGE_SOURCES.find((one) => SOURCE_AGENTS[one].join(",") === agents?.join(",")) ?? "claude_codex";
        const owed = this.owed.filter((one) => one.deviceId === deviceId);
        const isOwed = op === "clear" ? owed.some((one) => one.source === (agents === undefined ? null : source)) : owed.some((one) => one.source === null || one.source === source);

        if (op === "clear" ? !isOwed : isOwed || this.sources[source] === undefined || deviceId !== this.deviceId) {
            throw new Error("not allowed");
        }

        return "signature";
    }

    public switchOff(): void {
        if (this.since !== null && this.deviceId !== null) {
            this.owed = [...this.owed.filter((owed) => owed.deviceId !== this.deviceId), { deviceId: this.deviceId, source: null }];
        }

        this.since = null;
        this.sources = {};
        this.agentUsageCancel();
    }

    public switchOn(): void {
        this.since = Date.now();
        this.sources = { claude_codex: this.since };
    }

    public tick(source: UsageSource, isOn: boolean): void {
        if (isOn) {
            this.sources[source] = Date.now();

            return;
        }

        delete this.sources[source];

        // The real one ends the reading of what is no longer ticked, and of nothing else.
        if (this.reading === source) {
            this.endReading?.();
        }

        const deviceId = this.deviceId ?? "";

        this.owed = Object.keys(this.sources).length === 0 ? [{ deviceId, source: null }] : [...this.owed, { deviceId, source }];
    }
}

interface Said {
    body?: unknown;
    status: number;
}

let answer: (post: Post, route: string) => Promise<Said> | Said;
let core: FakeCore;
let folder: string;
let logged: string[];
let posts: Post[];
let prices: Mock<() => Promise<string | undefined>>;
let removed: string[];
let sender: AgentUsageSender;
/** What the backend holds, `day → answers`, by computer, and by `<computer> pi` of Pi and `<computer> opencode` of OpenCode. */
let stored: Map<string, Map<string, unknown>>;
let zone: string;

const taking = (post: Post): { body: unknown; status: number } => {
    const holder = post.agents === undefined ? post.deviceId : `${post.deviceId} ${post.agents.join(",")}`;

    if (post.op === "clear") {
        stored.delete(holder);

        if (post.agents === undefined) {
            stored.delete(`${post.deviceId} pi`);
            stored.delete(`${post.deviceId} opencode`);
        }

        return { body: { cleared: true }, status: 200 };
    }

    if (post.timeZone !== zone) {
        return { body: { error: "time_zone", timeZone: zone }, status: 409 };
    }

    const days = stored.get(holder) ?? new Map<string, unknown>();

    const told = post.days ?? [];

    for (const { date, rows } of told) {
        days.set(date, rows);
    }

    stored.set(holder, days);

    return { body: { stored: true }, status: 200 };
};

const saying =
    (status: number, body?: unknown): typeof answer =>
    () => {
        return { body, status };
    };

const makeSender = (): AgentUsageSender =>
    new AgentUsageSender({
        backend: new URL("https://backend.example"),
        core,
        fetch: async (url, init) => {
            const post = JSON.parse((JSON.parse(init?.body as string) as { payload: string }).payload) as Post;
            const route = new URL(url as URL).pathname;

            if (route === "/hosts/agent-usage") {
                posts.push(post);
            }

            const { body = {}, status } = await answer(post, route);

            return Response.json(body, { status });
        },
        isRemoved: () => removed.length > 0,
        log: (message) => {
            logged.push(message);
        },
        onChange: () => {},
        onRemoved: (deviceId) => {
            core.agentUsageSettled(deviceId, null, true);
            removed.push(deviceId);
        },
        prices,
        progress: bySource((source) => new Progress(path.join(folder, progressFileOf(source)))),
        sessions: () => ["s-1"],
    });

/** The app is started again: what is in memory is gone, and what is in files and in the core stays. */
const restart = (): void => {
    sender.stop();
    sender = makeSender();
    sender.start();
};

const pass = async (time: number): Promise<void> => {
    await vi.advanceTimersByTimeAsync(time);
};

const switchOn = async (): Promise<void> => {
    core.switchOn();
    sender.changed();
    await pass(1000);
};

const switchOff = async (): Promise<void> => {
    core.switchOff();
    sender.changed();
    await pass(1000);
};

/** What went wrong with the source, the first unless another is named. */
const troubleOf = (source: UsageSource = "claude_codex") => sender.view().sources.find((view) => view.source === source)?.trouble;

const daysOf = (post: Post | undefined): string[] => (post?.days ?? []).map(({ date }) => date);

/** The days the backend holds of a computer, as they came. */
const keptDays = (deviceId: string): string[] => [...stored.get(deviceId)?.keys() ?? []];

const sentDays = (): string[] => posts.flatMap((post) => daysOf(post));

beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(`${TODAY}T12:00:00Z`), toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    folder = mkdtempSync(path.join(tmpdir(), "agent-usage-"));
    answer = taking;
    core = new FakeCore();
    logged = [];
    posts = [];
    prices = vi.fn(async () => "{}");
    removed = [];
    stored = new Map();
    zone = "UTC";
    sender = makeSender();
    sender.start();
});

afterEach(() => {
    sender.stop();
    vi.useRealTimers();
    rmSync(folder, { force: true, recursive: true });
});

describe("while it is off", () => {
    it("reads nothing, sends nothing and asks for no price", async () => {
        await pass(2 * DAY);
        await sender.sendNow();

        expect(core.readings).toEqual([]);
        expect(posts).toEqual([]);
        expect(prices).not.toHaveBeenCalled();
        expect(sender.view()).toEqual({ isDeleting: false, isOn: false, isRunning: false, sources: [] });
    });

    it("ends a reading at once and sends nothing of it", async () => {
        core.held = ["claude_codex"];
        core.logs.set(TODAY, 1);
        await switchOn();
        expect(core.readings).toHaveLength(1);

        await switchOff();

        expect(posts.map(({ op }) => op)).toEqual(["clear"]);
    });
});

describe("the first report", () => {
    it("learns the time zone with one day, then goes back 90 days and names no empty one", async () => {
        zone = "Asia/Tokyo";
        core.logs = new Map([["2026-09-01", 9], ["2026-10-02", 3], ["2026-11-20", 2], [TODAY, 1]]);
        await switchOn();

        // The first guess and the answer to it.
        expect(core.readings[0]).toEqual([TODAY]);
        expect(core.readings).toHaveLength(2);
        expect(core.readings[1]).toEqual(daysBetween("2026-10-02", TODAY));
        expect(keptDays("dev1")).toEqual([TODAY, "2026-12-29", "2026-11-20", "2026-10-02"]);
        expect(sender.view()).toEqual({
            isDeleting: false,
            isOn: true,
            isRunning: false,
            sources: [{ sentAt: Date.now() - 1000, source: "claude_codex", unreadFiles: 2, unreadLines: 1 }],
        });
    });

    it("is cut into posts the backend takes, each signed later than the last", async () => {
        core.logs = new Map(daysBetween("2026-10-02", TODAY).map((day) => [day, 1]));
        await switchOn();

        expect(stored.get("dev1")?.size).toBe(90);
        expect(Math.max(...posts.map((post) => daysOf(post).length))).toBe(31);
        expect(posts.every((post, index) => index === 0 || post.issuedAt > (posts[index - 1]?.issuedAt ?? 0))).toBe(true);
    });

    it("goes on where it stopped, also after a restart", async () => {
        core.logs = new Map(daysBetween("2026-10-02", TODAY).map((day) => [day, 1]));
        answer = (post) => (posts.length > 2 ? { status: 503 } : taking(post));
        await switchOn();

        const first = keptDays("dev1");

        // The day that asked for the zone, and one full post.
        expect(first).toHaveLength(32);
        answer = taking;
        posts = [];
        restart();
        await pass(3 * MINUTE);

        expect(stored.get("dev1")?.size).toBe(90);
        // Of what was sent, only yesterday and today are sent again.
        expect(sentDays().filter((day) => first.includes(day))).toEqual([TODAY, "2026-12-29"]);
    });

    it("waits for a price list, without which no model has a name", async () => {
        prices.mockResolvedValue(undefined);
        await switchOn();

        expect(core.readings).toEqual([]);
        expect(troubleOf()).toBe("prices");

        prices.mockResolvedValue("{}");
        await pass(5 * MINUTE);

        expect(posts.length).toBeGreaterThan(0);
        expect(troubleOf()).toBeUndefined();
    });
});

describe("the time zone", () => {
    it("is asked for in UTC, never by naming this computer's own", async () => {
        const own = { ...new Intl.DateTimeFormat().resolvedOptions(), timeZone: "Asia/Tokyo" };
        const resolved = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue(own);

        zone = "Europe/Berlin";
        await switchOn();
        resolved.mockRestore();

        expect([...new Set(posts.map(({ timeZone }) => timeZone))]).toEqual(["UTC", "Europe/Berlin"]);
    });

    it.each([
        ["days", 4],
        ["weeks", 30],
    ])("loses no day when the app quit before anything was taken in it, and came back %s later", async (_, later) => {
        const used = daysBetween(addDays(TODAY, -3), addDays(TODAY, later));

        zone = "Europe/Berlin";
        core.logs = new Map(used.map((day) => [day, 1]));
        answer = (post) => (post.timeZone === zone ? { status: 503 } : taking(post));
        await switchOn();
        expect(posts.map(({ timeZone }) => timeZone)).toEqual(["UTC", zone]);

        sender.stop();
        vi.setSystemTime(Date.now() + later * DAY);
        answer = taking;
        restart();
        await pass(3 * MINUTE);

        expect(keptDays("dev1").toSorted((a, b) => a.localeCompare(b))).toEqual(used);
    });
});

describe("every hour", () => {
    beforeEach(async () => {
        core.logs = new Map([["2026-12-01", 5], [TODAY, 1]]);
        await switchOn();
        core.readings = [];
        posts = [];
    });

    it("reads today and yesterday, and sends them only when they changed", async () => {
        await pass(HOUR);
        await pass(HOUR);

        expect(core.readings).toEqual([["2026-12-29", TODAY], ["2026-12-29", TODAY]]);
        expect(posts).toHaveLength(0);

        core.logs.set(TODAY, 2);
        await pass(HOUR);

        expect(posts.map((post) => daysOf(post))).toEqual([[TODAY]]);
    });

    it("sends the days the app was closed on, and the rest of the last one", async () => {
        sender.stop();
        vi.setSystemTime(Date.now() + 5 * DAY);
        core.logs = new Map([["2027-01-02", 4], [TODAY, 7]]);
        restart();
        await pass(3 * MINUTE);

        expect(sentDays()).toEqual(["2027-01-04", "2027-01-03", "2027-01-02", TODAY]);
    });

    it("never sends an old day again, whose logs the agents may have deleted", async () => {
        sender.stop();
        vi.setSystemTime(Date.now() + 40 * DAY);
        // What is left of the last day told of, and a day after it.
        core.logs = new Map([["2027-01-20", 4], [TODAY, 1]]);
        restart();
        await pass(3 * MINUTE);

        expect(sentDays()).toEqual(["2027-02-08", "2027-02-07", "2027-01-20"]);
        expect(stored.get("dev1")?.get("2026-12-01")).toEqual([{ answers: 5 }]);
    });

    it("cuts the last 14 days anew in another time zone, the empty ones too, and leaves the older ones", async () => {
        zone = "Europe/Berlin";
        core.logs = new Map([["2026-12-01", 1], ["2026-12-20", 2], [TODAY, 3]]);
        await pass(HOUR);

        expect(posts.map(({ timeZone }) => timeZone)).toEqual(["UTC", "Europe/Berlin"]);
        expect(daysOf(posts[1])).toEqual(daysBetween("2026-12-17", TODAY).toReversed());

        posts = [];
        core.logs.set(TODAY, 4);
        await pass(HOUR);

        expect(sentDays()).toEqual([TODAY]);
    });

    it("waits longer after each failure, and stops when it is refused until it is asked", async () => {
        core.logs.set(TODAY, 2);
        answer = saying(503);
        await pass(HOUR);
        expect(posts).toHaveLength(1);
        await pass(5 * MINUTE);
        expect(posts).toHaveLength(2);
        await pass(5 * MINUTE);
        expect(posts).toHaveLength(2);
        await pass(5 * MINUTE);
        expect(posts).toHaveLength(3);
        expect(troubleOf()).toBe("send");

        answer = saying(403, { error: "refused" });
        await pass(HOUR);
        posts = [];
        core.readings = [];
        await pass(DAY);

        expect(troubleOf()).toBe("refused");
        expect(core.readings).toEqual([]);

        answer = taking;
        await sender.sendNow();

        expect(posts).toHaveLength(1);
    });
});

describe("switching it off", () => {
    beforeEach(async () => {
        core.logs.set(TODAY, 1);
        await switchOn();
        posts = [];
    });

    it.each([
        ["no answer", 503, {}],
        ["a network the organization refuses", 403, { error: "access_refused" }],
        ["a refusal", 403, { error: "refused" }],
        ["a later post", 409, { error: "stale" }],
        ["too many posts", 429, { error: "rate_limited" }],
        ["an unknown signature", 401, {}],
        ["a notice that proves nothing", 401, { error: "device_removed", payload: "removed dev1", signature: "forged" }],
        ["an answer of something else", 200, { stored: true }],
    ])("asks for the deletion until it is confirmed, after %s and a restart", async (_, status, body) => {
        answer = saying(status, body);
        await switchOff();
        await pass(HOUR);

        const asked = posts.length;

        expect(asked).toBeGreaterThan(3);
        expect(sender.view().isDeleting).toBe(true);

        restart();
        await pass(1000);
        expect(posts).toHaveLength(asked + 1);

        answer = taking;
        await pass(HOUR);

        expect(posts.every(({ op }) => op === "clear")).toBe(true);
        expect(stored.has("dev1")).toBe(false);
        expect(core.owed).toEqual([]);
        expect(sender.view().isDeleting).toBe(false);
    });

    it.each([
        ["a bare 401", saying(401), true],
        ["a refusal", saying(403, { error: "refused" }), false],
        ["a notice that proves nothing", saying(401, { error: "device_removed", payload: "removed dev1", signature: "forged" }), false],
        [
            "no answer",
            () => {
                throw new TypeError("offline");
            },
            undefined,
        ],
    ])("tells the core of %s, and stops when the core gives it up", async (_, said, isUnknown) => {
        answer = said;
        await switchOff();
        expect(core.unsettled).toEqual([["dev1", null, isUnknown]]);

        core.isGivingUp = true;
        await pass(HOUR);

        const asked = posts.length;

        await pass(DAY);

        expect(posts).toHaveLength(asked);
        expect(logged.filter((line) => line === "agent usage: the deletion was given up")).toHaveLength(1);
        expect(sender.view().isDeleting).toBe(false);
    });

    it("sends nothing new before the deletion is confirmed, and then starts from the beginning", async () => {
        answer = saying(503);
        await switchOff();
        core.logs.set("2026-11-01", 8);
        await switchOn();
        await pass(HOUR);

        expect(posts.every(({ op }) => op === "clear")).toBe(true);

        answer = taking;
        await pass(HOUR);

        expect(keptDays("dev1")).toEqual([TODAY, "2026-12-29", "2026-11-01"]);
    });

    it("asks while a report is under way", async () => {
        core.held = ["claude_codex"];
        core.logs.set(TODAY, 2);
        await pass(HOUR);
        expect(sender.view().isRunning).toBe(true);

        await switchOff();

        expect(stored.has("dev1")).toBe(false);
    });
});

describe("a tick for each agent", () => {
    const tick = async (source: UsageSource, isOn: boolean): Promise<void> => {
        core.tick(source, isOn);
        sender.changed();
        await pass(1000);
    };

    const tickPi = async (isOn: boolean): Promise<void> => await tick("pi", isOn);

    const pisPosts = (): Post[] => posts.filter(({ agents }) => agents?.join(",") === "pi");

    beforeEach(async () => {
        core.logs = new Map([["2026-11-20", 5], [TODAY, 1]]);
        core.pisLogs = new Map([["2026-10-02", 3], ["2026-11-20", 2], [TODAY, 4]]);
        await switchOn();
    });

    it("reads and sends nothing of another agent before it is ticked", async () => {
        await pass(DAY);
        await sender.sendNow();

        expect(core.pisReadings).toEqual([]);
        expect(pisPosts()).toEqual([]);
        expect(posts.every(({ agents }) => agents === undefined)).toBe(true);
    });

    it("sends the last 90 days of a new one once, and no day of the others with them", async () => {
        core.readings = [];
        posts = [];
        await tickPi(true);

        expect(core.pisReadings.at(-1)).toEqual(daysBetween("2026-10-02", TODAY));
        expect(keptDays("dev1 pi")).toEqual([TODAY, "2026-12-29", "2026-11-20", "2026-10-02"]);
        expect(core.readings).toEqual([]);
        expect(pisPosts()).toHaveLength(posts.length);

        posts = [];
        restart();
        await pass(HOUR);

        expect(sentDays().filter((day) => day < "2026-12-29")).toEqual([]);
        expect(sender.view().sources.map(({ source }) => source)).toEqual(["claude_codex", "pi"]);
    });

    it("sends the others' numbers while the backend does not know the new one, and that one's once it does", async () => {
        answer = (post) => (post.agents === undefined ? taking(post) : { body: { error: "malformed" }, status: 400 });
        await tickPi(true);
        core.logs.set(TODAY, 9);
        await pass(2 * HOUR);

        expect(stored.get("dev1")?.get(TODAY)).toEqual([{ answers: 9 }]);
        expect(stored.has("dev1 pi")).toBe(false);
        expect([troubleOf(), troubleOf("pi")]).toEqual([undefined, "send"]);

        answer = taking;
        await pass(6 * HOUR);

        expect(keptDays("dev1 pi")).toContain("2026-10-02");
        expect(troubleOf("pi")).toBeUndefined();
    });

    it("tells of no day while the core could not read the database, also the first time, and of all of them once it can", async () => {
        core.openCodesDatabase = "unreadable";
        posts = [];
        await tick("opencode", true);

        expect(posts).toEqual([]);
        expect(sender.view().sources[1]).toEqual({ source: "opencode", trouble: "unread", unreadFiles: 1, unreadLines: 0 });

        core.openCodesDatabase = new Map([["2026-10-02", 3], [TODAY, 4]]);
        await pass(HOUR);
        expect(keptDays("dev1 opencode")).toContain("2026-10-02");

        // Later too: what was told stays as it is.
        core.openCodesDatabase = "unreadable";
        posts = [];
        await pass(2 * HOUR);
        expect(posts).toEqual([]);
        expect(stored.get("dev1 opencode")?.get(TODAY)).toEqual([{ answers: 4 }]);
        expect(troubleOf("opencode")).toBe("unread");
    });

    it("asks for the deletion of one that is taken off until it is confirmed, and goes on with the others", async () => {
        await tickPi(true);
        answer = (post) => (post.op === "clear" ? { status: 503 } : taking(post));
        posts = [];
        await tickPi(false);
        restart();
        core.logs.set(TODAY, 9);
        await pass(HOUR);

        const asked = pisPosts();

        expect(asked.length).toBeGreaterThan(3);
        expect(asked.every(({ op }) => op === "clear")).toBe(true);
        expect(posts.filter(({ op }) => op === "clear")).toEqual(asked);
        expect(stored.get("dev1")?.get(TODAY)).toEqual([{ answers: 9 }]);
        expect(sender.view()).toMatchObject({ isDeleting: true, sources: [{ source: "claude_codex" }] });

        // Ticked again: nothing is told before the deletion, and everything after it.
        await tickPi(true);
        await pass(HOUR);
        expect(pisPosts().every(({ op }) => op === "clear")).toBe(true);

        answer = taking;
        await pass(2 * HOUR);

        expect(core.owed).toEqual([]);
        expect(keptDays("dev1 pi")).toContain("2026-10-02");
        expect(keptDays("dev1")).toContain("2026-11-20");
    });

    it.each([
        ["pi", "claude_codex", ["pi"]],
        ["claude_codex", "pi", ["claude", "codex"]],
    ] as const)("asks for the deletion of %s at once while the logs of %s are read, and again while that goes on", async (off, stays, agents) => {
        await tickPi(true);
        core.held = [off, stays];
        core.logs.set(TODAY, 9);
        core.pisLogs.set(TODAY, 9);
        posts = [];
        // The one that stays is read alone, or after the one that is taken off during its own reading.
        await pass(HOUR);
        expect(core.reading).toBe("claude_codex");

        answer = (post) => (post.op === "clear" ? { status: 503 } : taking(post));
        await tick(off, false);

        expect(core.reading).toBe(stays);
        expect(posts.map(({ agents: named, op }) => [op, named])).toEqual([["clear", agents]]);

        answer = taking;
        await pass(MINUTE);

        expect(core.reading).toBe(stays);
        expect(posts).toHaveLength(2);
        expect(core.owed).toEqual([]);
        expect(sender.view()).toMatchObject({ isDeleting: false, isRunning: true });
    });

    it("signs the deletion only after the answer to a post of another one that is under way", async () => {
        const report = { answer: (): void => {} };

        await tickPi(true);
        core.logs.set(TODAY, 9);
        posts = [];
        answer = async (post) => {
            if (post.op === "days") {
                await new Promise<void>((resolve) => {
                    report.answer = resolve;
                });
            }

            return taking(post);
        };
        await pass(HOUR);
        await tickPi(false);
        expect(posts.map(({ op }) => op)).toEqual(["days"]);

        report.answer();
        await pass(1000);

        expect(posts.map(({ op }) => op)).toEqual(["days", "clear"]);
        expect(posts[1]?.issuedAt).toBeGreaterThan(posts[0]?.issuedAt ?? Infinity);
        expect(stored.get("dev1")?.get(TODAY)).toEqual([{ answers: 9 }]);
        expect(stored.has("dev1 pi")).toBe(false);
    });

    it("takes everything back when the last tick goes off, and reads nothing more", async () => {
        await tickPi(true);
        await tickPi(false);
        posts = [];
        core.readings = [];
        await tick("claude_codex", false);
        await pass(DAY);

        expect(posts.map(({ agents, op }) => [op, agents])).toEqual([["clear", undefined]]);
        expect(core.readings).toEqual([]);
        expect(sender.view()).toEqual({ isDeleting: false, isOn: true, isRunning: false, sources: [] });
    });

    it("sends one deletion when the switch goes off, for all of them", async () => {
        await tickPi(true);
        posts = [];
        await switchOff();

        expect(posts.map(({ agents, op }) => [op, agents])).toEqual([["clear", undefined]]);
        expect(stored.size).toBe(0);
    });
});

describe("a clock that ran ahead", () => {
    it("holds up neither a report nor a deletion once it is right again", async () => {
        const start = performance.now();
        const right = (): number => Date.parse(`${TODAY}T12:00:00Z`) + performance.now() - start;

        // As the backend judges a signature.
        answer = (post) => (Math.abs(post.issuedAt - right()) > 10 * MINUTE ? { status: 401 } : taking(post));
        vi.setSystemTime(right() + 3 * DAY);
        await switchOn();
        expect(posts).toHaveLength(1);

        vi.setSystemTime(right());
        await pass(10 * MINUTE);
        expect(keptDays("dev1")).not.toEqual([]);

        vi.setSystemTime(right() + 3 * DAY);
        await switchOff();
        expect(core.owed).toEqual([{ deviceId: "dev1", source: null }]);

        vi.setSystemTime(right());
        await pass(10 * MINUTE);
        expect(core.owed).toEqual([]);
    });
});

describe("another pairing", () => {
    it("starts off, and the deletion for the last one is sent under its own name", async () => {
        core.logs.set(TODAY, 1);
        await switchOn();
        posts = [];

        core.switchOff();
        core.deviceId = "dev2";
        sender.changed();
        await pass(DAY);

        expect(posts.map(({ deviceId, op }) => [deviceId, op])).toEqual([["dev1", "clear"]]);
    });

    it("goes on telling when it was switched off and on while the last one's deletion was under way", async () => {
        const deletion = { confirm: (): void => {} };

        core.owed = [{ deviceId: "dev0", source: null }];
        answer = async (post) => {
            if (post.deviceId === "dev0") {
                await new Promise<void>((resolve) => {
                    deletion.confirm = resolve;
                });
            }

            return taking(post);
        };
        restart();
        await pass(1000);
        await switchOn();
        core.switchOff();
        await switchOn();
        deletion.confirm();
        await pass(HOUR);

        expect(core.owed).toEqual([]);
        expect(keptDays("dev1")).toContain(TODAY);
    });

    it("is not held up by a deletion the last one owes, and takes over nothing of it", async () => {
        core.logs = new Map([["2026-11-01", 8], [TODAY, 1]]);
        await switchOn();
        answer = (post) => (post.deviceId === "dev1" ? { status: 503 } : taking(post));
        core.switchOff();
        core.deviceId = "dev2";
        await switchOn();

        expect(keptDays("dev2")).toEqual([TODAY, "2026-12-29", "2026-11-01"]);
        expect(core.owed).toEqual([{ deviceId: "dev1", source: null }]);
    });
});

describe("a computer that was removed from the account", () => {
    const notice = (post: Post, route: string) =>
        route === "/hosts/ingest" ? { body: { error: "device_removed", payload: `removed ${post.deviceId}`, signature: "good" }, status: 401 } : { status: 401 };

    it("ends the deletion it owes, as its rows went with it", async () => {
        await switchOn();
        answer = notice;
        await switchOff();

        expect(core.owed).toEqual([]);
        expect(removed).toEqual(["dev1"]);
    });

    it("tells nothing more and owes nothing", async () => {
        answer = notice;
        await switchOn();
        await pass(DAY);

        expect(posts).toHaveLength(1);
        expect(core.since).toBeNull();
        expect(core.owed).toEqual([]);
    });

    it("reads nothing while it is known, or not certain, to be removed", async () => {
        removed.push("dev1");
        await switchOn();
        await pass(DAY);

        expect(core.readings).toEqual([]);
        expect(posts).toEqual([]);
    });
});

describe("a damaged file of what was told", () => {
    it("goes back 14 days only, as older days may have been told of", async () => {
        core.logs = new Map([["2026-12-01", 1], ["2026-12-20", 2], [TODAY, 3]]);
        core.switchOn();
        core.sources.claude_codex = Date.now() - DAY;
        sender.stop();
        writeFileSync(path.join(folder, "agent-usage.json"), "{ not json");
        sender = makeSender();
        sender.start();
        await pass(3 * MINUTE);

        expect(keptDays("dev1")).toEqual([TODAY, "2026-12-29", "2026-12-20"]);
    });
});
