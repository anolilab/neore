/**
 * An agent's use of the panel. The core asks twice about each call (`device-core/src/engine/panel.rs`): first what it WOULD do, in words
 * for the person, then, once they agreed, to do that. A description is good once, for the page it was made from: when the page, or an
 * element it names, is no longer what the person was shown, nothing is done.
 *
 * Each agent has its own profile, and each chat its own tab in it. The person sees the tab at work and can take it over at any
 * time; while they hold it, no input of the agent's reaches it.
 */
import { createHash, randomUUID } from "node:crypto";

import { shown } from "../../shown.js";
import { isPrivateTarget, isServicePort, parsePageUrl } from "../address.js";
import type { PageDriver } from "./driver.js";
import { isKey, needsElement } from "./driver.js";
import { DriverError } from "./driver-error.js";
import type { ElementRef, Snapshot } from "./snapshot.js";
import { COLOR_FIELD } from "./snapshot.js";

/** The page of one chat's tab. */
export interface AgentTab {
    driver: PageDriver;
    id: string;
    /** The page waits for the person: a login, a dialog, a permission. */
    isAsking: () => boolean;
    /** The page was refused for its certificate: there is none to read, and only the person can open it, in their own tab. */
    isRefused: () => boolean;
    load: (url: URL) => Promise<void>;
    url: () => string;
}

export interface AgentPanel {
    /** Tells the panel who works in the tab now. */
    mark: (tab: string, state: AgentMark) => void;
    /** The tab as it is, or undefined when it is gone or put away. Opens nothing and loads nothing: this is asked before the person agreed. */
    peek: (tab: string) => AgentTab | undefined;
    /** The chat's tab, on screen or right under the person's own tab; opened, with the panel, when there is none. Never takes the keyboard. */
    show: (tab: string | undefined, profile: string) => AgentTab | undefined;
}

/** What the panel says about an agent's tab. */
export interface AgentMark {
    busy: boolean;
    /** The person has taken it over. */
    held: boolean;
}

/** What a recording is told (`recording/recorder.ts`). */
export interface AgentRecorder {
    /** The page as it is now, after a step in our words, which hold nothing that was typed. `false` when there is no picture of it. */
    note: (moment: { agent: string; caption: string; profile: string; tab: AgentTab }) => Promise<boolean>;
}

export interface BrowserQuestion {
    /** Whose computer it is: the account it is paired with. */
    account?: unknown;
    agent?: { id?: unknown; name?: unknown };
    id: number;
    input?: unknown;
    phase: "cancel" | "describe" | "run";
    threadId?: unknown;
    token?: unknown;
    tool?: unknown;
}

interface Step {
    direction?: "down" | "up";
    do: "back" | "click" | "press" | "scroll" | "select" | "type";
    key?: string;
    option?: string;
    ref?: number;
    submit?: boolean;
    text?: string;
}

interface Session {
    /** Whose tab it is: a chat can be given to another agent, which starts without one. */
    profile: string;
    /** The page as the agent was last given it. */
    seen?: { document: number; snapshot: Snapshot };
    tab?: string;
}

interface Plan {
    at: number;
    /** The document it was made for; absent for one that opens a page. */
    document?: number;
    elements: Map<number, ElementRef>;
    /** There was no picture of the page in this call, and none is tried again: each try takes of the agent's time. */
    isUnseen?: boolean;
    label: string;
    profile: string;
    steps: Step[];
    thread: string;
    url?: URL;
}

/** A description the person never answered is worth nothing after the call itself has expired. */
const PLAN_MS = 6 * 60_000;
const MAX_PLANS = 20;
const PLAIN_ID = /^[a-z\d]{1,64}$/u;

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/**
 * The profile of an agent, by the id the backend signed. The plain assistant has no id of its own: its profile is the account's, so that
 * another account on this computer does not find its logins.
 */
export const agentProfile = (id: unknown, account: unknown): string => {
    if (typeof id !== "string" || id === "") {
        return `agent-assistant${shortHash(String(account))}`;
    }

    return `agent-${PLAIN_ID.test(id) ? id : shortHash(id)}`;
};

const originOf = (raw: string): string => URL.parse(raw)?.origin ?? raw.slice(0, 200);

const HELD = "The user has taken control of the browser. Wait until they give it back, or ask them.";
const ASKING = "The page is waiting for the user (a login, a permission or a dialog) in the browser panel. Ask them to answer it there.";
const UNTRUSTED =
    "The page was not opened: its certificate is not trusted. Only the user can decide to open it, in a tab of their own, and it cannot be used from here. Tell them.";
const CHANGED = "The page changed since it was read, so nothing was done. Read it again.";
const BUSY = "Another action is still running in this browser. Do one after the other.";
const NO_PAGE = "No page is open. Open one first.";
const STOPPED = "The call was cancelled.";
const POINTING = "The user is pointing at things on the page. Wait until they are done.";
/** How long pointing waits for a call that is under way in the tab. */
const DRAIN_MS = 10_000;

const PAST: Readonly<Record<string, string>> = { button: "the button", link: "the link", textbox: "the text field" };

/** An element by its kind and name, and by its site where that is not the page's. */
const nameOf = ({ name, origin, role }: ElementRef, site: string): string =>
    `${PAST[role] ?? `the ${role}`} “${name === "" ? "(no name)" : shown(name)}”${origin === site ? "" : `, in a frame of ${shown(origin)}`}`;

/** What the agent is told in place of the page: there is none, or it belongs to the person while it asks them, and is read once they have answered. */
const whyUnread = (tab: AgentTab, notes: string[]): string | undefined => {
    if (tab.isRefused()) {
        return [...notes, UNTRUSTED].join("\n");
    }

    if (!tab.isAsking()) {
        return undefined;
    }

    return notes.length === 0 ? ASKING : notes.join("\n");
};

const SETTINGS: Readonly<Record<string, string>> = { mixed: "partly on", true: "on" };

/** What a click does, where the name alone does not say it. */
const effectOf = ({ detail, role }: ElementRef): string => {
    if (detail === "") {
        return "";
    }

    if (role === "link") {
        const { host = "", password = "", username = "" } = URL.parse(detail) ?? {};
        const address = shown(detail);
        // `https://bank.example@evil.example` is a page of the second.
        const site = username === "" && password === "" ? "" : ` (the site ${host})`;

        return `, which leads to ${address.length > 500 ? `${address.slice(0, 500)}…` : address}${site}`;
    }

    return `, which is ${SETTINGS[detail] ?? "off"} now`;
};

const isSame = (known: ElementRef, now: Awaited<ReturnType<PageDriver["look"]>>): boolean =>
    now?.name === known.name && now.role === known.role && now.detail === known.detail && now.origin === known.origin;

/** A step for a recording. Unlike the words the person approves it leaves out what is typed or chosen: a recording is kept. */
const captionOf = (index: number, { elements, steps }: Plan): string => {
    const step = steps[index] as Step;
    const element = elements.get(step.ref ?? 0);
    const name = element === undefined ? "the page" : `${PAST[element.role] ?? `the ${element.role}`} “${shown(element.name).slice(0, 120)}”`;

    switch (step.do) {
        case "back": {
            return "Goes back";
        }
        case "click": {
            // Which one was chosen can be the month of a card.
            return element?.role === "option" ? "Clicks an option" : `Clicks ${name}`;
        }
        case "press": {
            return `Presses ${step.key ?? ""}`;
        }
        case "scroll": {
            return `Scrolls ${step.direction ?? "down"}`;
        }
        case "select": {
            return `Chooses in ${name}`;
        }
        default: {
            return `Types into ${name}`;
        }
    }
};

const planOpen = (input: unknown): { plan: Pick<Plan, "elements" | "steps" | "url">; words: string } => {
    const url = parsePageUrl(String((input as { url?: unknown } | null)?.url ?? ""));

    if (url === undefined) {
        throw new DriverError("That is not a web address.");
    }

    if (isServicePort(url)) {
        throw new DriverError("That port belongs to a debugger, a database or another service, and is not opened.");
    }

    return {
        plan: { elements: new Map(), steps: [], url },
        words: `Open ${url.href}${isPrivateTarget(url.hostname) ? "\nThis address is on this computer or its network." : ""}`,
    };
};

/** The element a key goes to: the one the step before was on, or a key before that only worked in it. */
const elementBefore = (steps: Step[], index: number): number | undefined => {
    for (const step of steps.slice(0, index).toReversed()) {
        if (["click", "select", "type"].includes(step.do)) {
            return step.ref;
        }

        if (step.do !== "press" || !needsElement(step.key ?? "")) {
            return undefined;
        }
    }

    return undefined;
};

interface PlannedPage {
    elements: Map<number, ElementRef>;
    site: string;
    snapshot: Snapshot;
    steps: Step[];
    tab: AgentTab;
}

/** One step for the person, naming the element as the page shows it now and not as it was when the agent read it. */
const wordsOf = async (index: number, { elements, site, snapshot, steps, tab }: PlannedPage): Promise<string> => {
    const step = steps[index] as Step;

    if (step.do === "back") {
        return "Go back to the page before";
    }

    if (step.do === "scroll") {
        return `Scroll ${step.direction ?? "down"}`;
    }

    if (step.do === "press") {
        const key = step.key ?? "";

        if (!isKey(key)) {
            throw new DriverError("That is not a key that can be pressed.");
        }

        const element = elements.get(elementBefore(steps, index) ?? 0);

        if (element === undefined && needsElement(key)) {
            throw new DriverError(`${key} goes to the element that has the keyboard, so it has to follow a step on that element.`);
        }

        return element === undefined ? `Press ${key}` : `Press ${key} in ${nameOf(element, site)}`;
    }

    const known = snapshot.refs.get(step.ref ?? 0);

    if (known === undefined) {
        throw new DriverError(`There is no element ${String(step.ref)} on this page.`);
    }

    if (!isSame(known, await tab.driver.look(known))) {
        throw new DriverError(CHANGED);
    }

    elements.set(step.ref ?? 0, known);

    switch (step.do) {
        case "click": {
            return `Click ${nameOf(known, site)}${effectOf(known)}`;
        }
        case "select": {
            return `Choose “${shown(step.option ?? "")}” in ${nameOf(known, site)}`;
        }
        default: {
            return `Type “${shown(step.text ?? "")}” into ${nameOf(known, site)}${step.submit === true ? " and press Enter" : ""}`;
        }
    }
};

const carryOutStep = async (index: number, { elements, steps }: Plan, { driver }: AgentTab): Promise<void> => {
    const step = steps[index] as Step;

    if (step.do === "back") {
        driver.back();
        await driver.settle();

        return;
    }

    if (step.do === "scroll") {
        await driver.scroll(step.direction ?? "down");

        return;
    }

    if (step.do === "press") {
        const key = step.key ?? "";

        await driver.press(key, needsElement(key) ? elements.get(elementBefore(steps, index) ?? 0) : undefined);

        return;
    }

    const element = elements.get(step.ref ?? 0);

    // The person agreed to “Cancel”: a page that made it “Pay” meanwhile gets no click.
    if (element === undefined || !isSame(element, await driver.look(element))) {
        throw new DriverError(CHANGED);
    }

    if (step.do === "click") {
        if (element.role === COLOR_FIELD) {
            throw new DriverError("A click there opens a picker on the user's screen. Type the colour instead, as #336699.");
        }

        await driver.click(element);
    } else if (step.do === "select") {
        await driver.select(element, step.option ?? "");
    } else {
        await driver.type(element, step.text ?? "");

        if (step.submit === true) {
            await driver.press("Enter", element);
        }
    }
};

export class AgentBrowser {
    private readonly cancelled = new Set<number>();

    private readonly held = new Set<string>();

    private readonly plans = new Map<string, Plan>();

    /** The tabs a person points at, each under a mark of the time it began: one that waited too long takes back its own mark only. */
    private readonly pointed = new Map<string, symbol>();

    /** The calls and descriptions under way, by tab: each resolves when it no longer touches the page. */
    private readonly underWay = new Map<string, Set<Promise<void>>>();

    /** The questions that are being answered now. */
    private readonly running = new Set<number>();

    private readonly sessions = new Map<string, Session>();

    /** One call at a time in a chat's tab. */
    private readonly working = new Set<string>();

    public constructor(
        private readonly panel: AgentPanel,
        private readonly options: { now: () => number; onProfile: (profile: string, name: string) => void; recorder?: AgentRecorder },
    ) {}

    /** Answers one question of the core: what it says, or `error`. Never throws. */
    public async answer(question: BrowserQuestion): Promise<{ error: string } | { ok: Record<string, string> } | undefined> {
        if (question.phase === "cancel") {
            if (this.running.has(question.id)) {
                this.cancelled.add(question.id);
            }

            return undefined;
        }

        this.running.add(question.id);

        try {
            return { ok: question.phase === "describe" ? await this.describe(question) : { output: await this.run(question) } };
        } catch (error) {
            return { error: error instanceof DriverError ? error.message : "The browser panel could not do that." };
        } finally {
            this.running.delete(question.id);
            this.cancelled.delete(question.id);
        }
    }

    /** The person takes the tab, or gives it back. */
    public hold(tab: string, isHeld: boolean): void {
        const driver = this.panel.peek(tab)?.driver;

        // What the person types while they have the page is theirs, and so it stays when they give it back.
        driver?.personWorked();

        if (isHeld) {
            this.held.add(tab);
            driver?.detach();
        } else {
            this.held.delete(tab);
        }

        this.panel.mark(tab, { busy: false, held: isHeld });
    }

    /**
     * The person points at things on the page, or is done. From the start every call on the tab is refused; `false` when one already under way did
     * not end in time, and then nothing is refused. A tab the person had taken over stays theirs.
     */
    public async point(tab: string, isOn: boolean): Promise<boolean> {
        if (!isOn) {
            this.pointed.delete(tab);

            return true;
        }

        const mark = Symbol("pointing");

        this.pointed.set(tab, mark);

        const timer: { id?: NodeJS.Timeout } = {};
        const drained = async (): Promise<boolean> => {
            await Promise.all(this.underWay.get(tab) ?? []);

            return true;
        };
        const isDrained = await Promise.race([
            drained(),
            new Promise<false>((resolve) => {
                timer.id = setTimeout(resolve, DRAIN_MS, false);
            }),
        ]);

        clearTimeout(timer.id);

        // Taken back, or taken over by a newer start, while this one waited.
        if (this.pointed.get(tab) !== mark) {
            return false;
        }

        if (!isDrained) {
            this.pointed.delete(tab);

            return false;
        }

        this.panel.peek(tab)?.driver.personWorked();

        return true;
    }

    /** The tab is gone. */
    public forget(tab: string): void {
        this.held.delete(tab);
        this.pointed.delete(tab);

        for (const [thread, session] of this.sessions) {
            if (session.tab === tab) {
                this.sessions.delete(thread);
            }
        }
    }

    /** Another account has the computer, or none: what was approved or read under the one before is nobody's. */
    public reset(): void {
        this.plans.clear();
        this.sessions.clear();
        this.held.clear();
    }

    private async describe({ account, agent, input, threadId, tool }: BrowserQuestion): Promise<{ detail: string; token: string }> {
        if (typeof threadId !== "string" || threadId === "") {
            throw new DriverError("The browser is used from a chat only.");
        }

        // Looking at the page for this one would get in the way of that one.
        if (this.working.has(threadId)) {
            throw new DriverError(BUSY);
        }

        const profile = agentProfile(agent?.id, account);
        const label = typeof agent?.name === "string" && agent.name !== "" ? shown(agent.name.slice(0, 80)) : "Assistant";
        const plan = tool === "browser_open" ? planOpen(input) : await this.planPage(tool, input, threadId, profile);
        const token = randomUUID();

        this.prunePlans();
        this.plans.set(token, { ...plan.plan, at: this.options.now(), label, profile, thread: threadId });

        const where = `In the browser of ${label}, which is signed in only where you signed it in.`;

        return { detail: `${plan.words}\n\n${where} The page's console errors and failed requests are read too.`, token };
    }

    private async planPage(
        tool: unknown,
        input: unknown,
        thread: string,
        profile: string,
    ): Promise<{ plan: Pick<Plan, "document" | "elements" | "steps">; words: string }> {
        const { seen, tab } = this.pageOf(thread, profile);
        const site = originOf(tab.url());

        if (tool === "browser_read") {
            return { plan: { document: tab.driver.document, elements: new Map(), steps: [] }, words: `Read the page that is open, on ${site}` };
        }

        const { steps } = input as { steps: Step[] };

        if (seen === undefined || seen.document !== tab.driver.document) {
            throw new DriverError(CHANGED);
        }

        const page: PlannedPage = { elements: new Map(), site, snapshot: seen.snapshot, steps, tab };
        const words: string[] = [];
        const { document } = seen;

        const done = this.track(tab.id);

        try {
            await tab.driver.begin(() => {
                throw new DriverError(CHANGED);
            }, tab.isAsking);

            for (const index of steps.keys()) {
                // eslint-disable-next-line no-await-in-loop -- in the order the person reads them
                words.push(`${String(index + 1)}. ${await wordsOf(index, page)}`);
            }
        } finally {
            tab.driver.end();
            done();
        }

        return { plan: { document, elements: page.elements, steps }, words: `On ${site}:\n${words.join("\n")}` };
    }

    private async run({ id, token }: BrowserQuestion): Promise<string> {
        const plan = typeof token === "string" ? this.plans.get(token) : undefined;

        if (plan === undefined || plan.at + PLAN_MS < this.options.now()) {
            throw new DriverError("That was not approved, or too long ago.");
        }

        // Good once, whatever comes of it.
        this.plans.delete(token as string);

        if (this.working.has(plan.thread)) {
            throw new DriverError(BUSY);
        }

        this.working.add(plan.thread);

        const session: Session = this.sessionOf(plan.thread, plan.profile) ?? { profile: plan.profile };
        let tab: AgentTab | undefined;
        let done: (() => void) | undefined;

        try {
            tab = this.panel.show(session.tab, plan.profile);

            if (tab === undefined) {
                throw new DriverError("The browser panel is off, or has no room for another tab.");
            }

            const { id: tabId } = tab;
            const shownTab = tab;

            this.options.onProfile(plan.profile, plan.label);
            this.sessions.set(plan.thread, { ...session, tab: tabId });
            this.guard(shownTab, id);
            done = this.track(tabId);
            this.panel.mark(tabId, { busy: true, held: false });

            return await this.carryOut(plan, shownTab, id);
        } finally {
            this.working.delete(plan.thread);

            if (tab !== undefined) {
                tab.driver.end();
                this.panel.mark(tab.id, { busy: false, held: this.held.has(tab.id) });
            }

            done?.();
        }
    }

    private async carryOut(plan: Plan, tab: AgentTab, id: number): Promise<string> {
        const { driver } = tab;
        const notes: string[] = [];

        if (plan.url !== undefined) {
            await tab.load(plan.url);

            if (tab.isRefused()) {
                return UNTRUSTED;
            }
        } else if (plan.document !== driver.document) {
            throw new DriverError(CHANGED);
        }

        // Once there is a page: a tab that never had one answers nothing.
        await driver.begin(() => this.guard(tab, id), tab.isAsking);

        await this.note(plan, tab, id, plan.url === undefined ? "Looks at the page" : `Opens ${shown(plan.url.origin)}`);

        for (const index of plan.steps.keys()) {
            if (index > 0 && driver.document !== plan.document) {
                notes.push(`The page changed after step ${String(index)}; the other steps were not done.`);
                break;
            }

            this.guard(tab, id);
            // eslint-disable-next-line no-await-in-loop -- in the order that was approved
            await carryOutStep(index, plan, tab);
            // eslint-disable-next-line no-await-in-loop -- as above
            await driver.afterStep();
            // eslint-disable-next-line no-await-in-loop -- as above
            await this.note(plan, tab, id, captionOf(index, plan));

            if (tab.isAsking()) {
                notes.push(`After step ${String(index + 1)}: ${ASKING}`);
                break;
            }
        }

        const unread = whyUnread(tab, notes);

        if (unread !== undefined) {
            return unread;
        }

        await driver.settle();
        this.guard(tab, id);

        if (driver.takeFileRequest()) {
            notes.push("The page asked for a file. Only the user can choose one: ask them to take control of the page and do it there.");
        }

        const snapshot = await driver.read();

        this.sessions.set(plan.thread, { profile: plan.profile, seen: { document: driver.document, snapshot }, tab: tab.id });

        // The errors first: what is over the limit of an answer is cut off its end.
        return [...notes, driver.errors(), snapshot.text].filter(Boolean).join("\n\n");
    }

    /** Tells the recording. Nothing of a page the person has or is asked something by, and nothing that goes wrong here keeps the agent from its work. */
    private async note(plan: Plan, tab: AgentTab, id: number, caption: string): Promise<void> {
        if (this.options.recorder === undefined || plan.isUnseen === true) {
            return;
        }

        try {
            this.guard(tab, id);

            const { label: agent, profile } = plan;

            Object.assign(plan, { isUnseen: !(await this.options.recorder.note({ agent, caption, profile, tab })) });
        } catch {
            Object.assign(plan, { isUnseen: true });
        }
    }

    /** Before every input: the person may have taken the tab, or stopped the call, since the last one. */
    private guard(tab: AgentTab, id: number): void {
        if (this.cancelled.has(id)) {
            throw new DriverError(STOPPED);
        }

        if (this.pointed.has(tab.id)) {
            throw new DriverError(POINTING);
        }

        if (this.held.has(tab.id)) {
            throw new DriverError(HELD);
        }

        if (tab.isAsking()) {
            throw new DriverError(ASKING);
        }
    }

    /** Notes work that touches a tab's page; the returned function says it is over. */
    private track(tab: string): () => void {
        const calls = this.underWay.get(tab) ?? new Set<Promise<void>>();
        let end = (): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the lib this compiles against has no `withResolvers`
        const call = new Promise<void>((resolve) => {
            end = resolve;
        });

        this.underWay.set(tab, calls);
        calls.add(call);

        return () => {
            calls.delete(call);
            end();
        };
    }

    private pageOf(thread: string, profile: string): { seen: Session["seen"]; tab: AgentTab } {
        const session = this.sessionOf(thread, profile);
        const tab = session?.tab === undefined ? undefined : this.panel.peek(session.tab);

        if (session === undefined || tab === undefined || tab.url() === "") {
            throw new DriverError(NO_PAGE);
        }

        if (this.pointed.has(tab.id)) {
            throw new DriverError(POINTING);
        }

        if (this.held.has(tab.id)) {
            throw new DriverError(HELD);
        }

        if (tab.isAsking()) {
            throw new DriverError(ASKING);
        }

        if (tab.isRefused()) {
            throw new DriverError(UNTRUSTED);
        }

        return { seen: session.seen, tab };
    }

    private sessionOf(thread: string, profile: string): Session | undefined {
        const session = this.sessions.get(thread);

        return session?.profile === profile ? session : undefined;
    }

    private prunePlans(): void {
        const now = this.options.now();

        for (const [token, plan] of this.plans) {
            if (plan.at + PLAN_MS < now || this.plans.size >= MAX_PLANS) {
                this.plans.delete(token);
            }
        }
    }
}
