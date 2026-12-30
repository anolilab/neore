import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addDays, daysBetween } from "./days";
import { Progress } from "./progress";
import type { AgentUsageCore } from "./sender";
import { AgentUsageSender } from "./sender";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TODAY = "2026-12-30";

interface Post {
    days?: { date: string; rows: unknown[] }[];
    deviceId: string;
    issuedAt: number;
    op: "clear" | "days";
    timeZone?: string;
}

/** The core as far as the switch goes: it reads and signs what the real one would (`engine/agent_usage.rs`). */
class FakeCore implements AgentUsageCore {
    /** A reading waits until it is cancelled. */
    public isHeld = false;

    /** The answers in the logs, by day. */
    public logs = new Map<string, number>();

    /** The limits of a deletion are the core's. */
    public isGivingUp = false;

    public owed: string[] = [];

    /** What was asked to be read, the days of each reading. */
    public readings: string[][] = [];

    /** What the backend signs a removal with. */
    public secret = "good";

    public since: number | null = null;

    /** What each answer to a deletion was told as. */
    public unsettled: [deviceId: string, isUnknown: boolean | undefined][] = [];

    private endReading: (() => void) | undefined;

    public constructor(public deviceId: string | null = "dev1") {}

    public agentUsageCancel(): void {
        this.endReading?.();
    }

    public async agentUsageRead(request: string): Promise<string> {
        if (this.since === null) {
            throw new Error("off");
        }

        const { days } = JSON.parse(request) as { days: { key: string }[] };

        this.readings.push(days.map(({ key }) => key));

        if (this.isHeld) {
            await new Promise<void>((_resolve, reject) => {
                this.endReading = () => reject(new Error("cancelled"));
            });
        }

        return JSON.stringify({
            days: days.map(({ key }) => { return { date: key, rows: this.logs.has(key) ? [{ answers: this.logs.get(key) }] : [] }; }),
            unreadFiles: 2,
            unreadLines: 1,
        });
    }

    public agentUsageSettled(deviceId: string, removed: boolean): void {
        this.owed = this.owed.filter((owed) => owed !== deviceId);

        if (removed && this.deviceId === deviceId) {
            this.since = null;
        }
    }

    public agentUsageUnsettled(deviceId: string, isUnknown?: boolean): boolean {
        this.unsettled.push([deviceId, isUnknown]);

        if (this.isGivingUp) {
            this.owed = this.owed.filter((owed) => owed !== deviceId);
        }

        return this.isGivingUp;
    }

    public agentUsageStatus(): string {
        return JSON.stringify({ deviceId: this.deviceId, owed: this.owed, since: this.since });
    }

    public removalNoticeHolds(deviceId: string, payload: string, signature: string): boolean {
        return payload === `removed ${deviceId}` && signature === this.secret;
    }

    public signAgentUsage(payload: string): string {
        const { deviceId, op } = JSON.parse(payload) as Post;
        const isOwed = this.owed.includes(deviceId);

        if (op === "clear" ? !isOwed : isOwed || this.since === null || deviceId !== this.deviceId) {
            throw new Error("not allowed");
        }

        return "signature";
    }

    public switchOff(): void {
        if (this.since !== null && this.deviceId !== null) {
            this.owed.push(this.deviceId);
        }

        this.since = null;
        this.agentUsageCancel();
    }

    public switchOn(): void {
        this.since = Date.now();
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
/** What the backend holds, `day → answers`, by computer. */
let stored: Map<string, Map<string, unknown>>;
let zone: string;

const taking = (post: Post): { body: unknown; status: number } => {
    if (post.op === "clear") {
        stored.delete(post.deviceId);

        return { body: { cleared: true }, status: 200 };
    }

    if (post.timeZone !== zone) {
        return { body: { error: "time_zone", timeZone: zone }, status: 409 };
    }

    const days = stored.get(post.deviceId) ?? new Map<string, unknown>();

    const told = post.days ?? [];

    for (const { date, rows } of told) {
        days.set(date, rows);
    }

    stored.set(post.deviceId, days);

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
            core.agentUsageSettled(deviceId, true);
            removed.push(deviceId);
        },
        prices,
        progress: new Progress(path.join(folder, "agent-usage.json")),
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
        expect(sender.view()).toEqual({ isDeleting: false, isOn: false, isRunning: false, unreadFiles: 0, unreadLines: 0 });
    });

    it("ends a reading at once and sends nothing of it", async () => {
        core.isHeld = true;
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
        expect(sender.view()).toEqual({ isDeleting: false, isOn: true, isRunning: false, sentAt: Date.now() - 1000, unreadFiles: 2, unreadLines: 1 });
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
        expect(sender.view().trouble).toBe("prices");

        prices.mockResolvedValue("{}");
        await pass(5 * MINUTE);

        expect(posts.length).toBeGreaterThan(0);
        expect(sender.view().trouble).toBeUndefined();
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
        expect(sender.view().trouble).toBe("send");

        answer = saying(403, { error: "refused" });
        await pass(HOUR);
        posts = [];
        core.readings = [];
        await pass(DAY);

        expect(sender.view().trouble).toBe("refused");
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
        expect(core.unsettled).toEqual([["dev1", isUnknown]]);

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
        core.isHeld = true;
        core.logs.set(TODAY, 2);
        await pass(HOUR);
        expect(sender.view().isRunning).toBe(true);

        await switchOff();

        expect(stored.has("dev1")).toBe(false);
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
        expect(core.owed).toEqual(["dev1"]);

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

        core.owed = ["dev0"];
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
        expect(core.owed).toEqual(["dev1"]);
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
        core.since = Date.now() - DAY;
        sender.stop();
        writeFileSync(path.join(folder, "agent-usage.json"), "{ not json");
        sender = makeSender();
        sender.start();
        await pass(3 * MINUTE);

        expect(keptDays("dev1")).toEqual([TODAY, "2026-12-29", "2026-12-20"]);
    });
});
