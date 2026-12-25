/**
 * One call of an agent, from the backend's signed envelope to this browser's signed answer (`docs/agents/extension-agent-browser.md`): is it ours, may the
 * site be used, does the person have to be asked and with which words, and is the page still what they were asked about. No React and no backend here.
 */
import { signDevicePayload, verifyDevicePayload } from "@neore/backend/devices/signing";

import { isRecord } from "./is-record";
import type { PageAnswer, PageElement } from "./page-agent";
import { Denial, Refusal } from "./refusal";
import { originPattern, parseAddress, plainAddress, siteOf } from "./sites";
import type { SiteMode } from "./store";
import type { AgentPage } from "./tab";
import type { Request, Step, TOOLS } from "./tools";
import { ACT, OPEN, READ, requestOf } from "./tools";
import { shown } from "./words";

/** One thing the agent would do. Only quoted words are ever cut in `text`, so what follows from it is always in sight. */
export interface Line {
    text: string;
    /** With every word whole, when `text` leaves some out. */
    whole?: string;
}

/** A question for the person. */
export interface Question {
    /** The page it is about. Empty for one that is still to be opened, which `lines` names. */
    address: string;
    /** Who asks: the chat's agent, or the plain assistant. */
    agent: string;
    /** The site is not allowed yet: a yes has to come with the browser's permission for it. */
    allowSite?: { origin: string };
    chat: string;
    host: string;
    id: string;
    /** What it would do, one line each. */
    lines: Line[];
    /** The chat has read text the person did not write. */
    tainted: boolean;
    thread: string;
}

export type Answer = { allowed: false; reason: "denied" | "stopped" | "timeout" } | { allowed: true; mode?: SiteMode };

/** The browser and the person, as a call needs them; tests stand in for both. */
export interface AgentPorts {
    ask: (question: Question, until: number, aborted: AbortSignal) => Promise<Answer>;
    /** Tells the chat that the call runs now. False when it is over there, by its time or by Stop: nothing may be done then. */
    begin: (callId: string) => Promise<boolean>;
    goBack: (page: AgentPage, aborted: AbortSignal) => Promise<void>;
    inPage: (page: AgentPage, command: Parameters<typeof import("./tab").inPage>[1], aborted: AbortSignal) => Promise<PageAnswer>;
    modeOf: (host: string) => Promise<SiteMode | undefined>;
    now: () => number;
    openIn: (thread: string, url: URL, aborted: AbortSignal) => Promise<void>;
    pageOf: (thread: string) => Promise<AgentPage | { refused: string }>;
    /** Tells the chat that the person is asked. */
    prompting: (callId: string) => void;
    /** False when this browser is no longer paired as it was: then nothing was allowed. */
    saveSite: (host: string, mode: SiteMode) => Promise<boolean>;
}

/** What a page may bring into the chat. */
const MAX_PAGE_CHARS = 30_000;

/** The answer has to be back before the backend gives the call up. */
const ANSWER_MARGIN_MS = 5000;

const MAX_ID = 128;

interface Call {
    agent: string;
    callId: string;
    chat: string;
    expiresAt: number;
    request: Request;
    tainted: boolean;
    thread: string;
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");

const readCall = (envelope: string, deviceId: string, now: number): Call => {
    const parsed: unknown = JSON.parse(envelope);

    if (!isRecord(parsed) || parsed.v !== 1 || parsed.kind !== "call" || parsed.deviceId !== deviceId) {
        throw new Refusal("the call is not for this browser");
    }

    const { callId, expiresAt, taintedBy, threadId } = parsed;

    if (typeof callId !== "string" || callId.length > MAX_ID || typeof threadId !== "string" || threadId.length > MAX_ID || typeof expiresAt !== "number") {
        throw new Refusal("the call is not whole");
    }

    if (now >= expiresAt - ANSWER_MARGIN_MS) {
        throw new Refusal("the call came too late");
    }

    const request = requestOf(parsed.tool, parsed.input);

    if (request === undefined) {
        throw new Refusal("the input is not complete");
    }

    return {
        agent: text(parsed.agentName, 80) || "The assistant",
        callId,
        chat: text(parsed.threadTitle, 200),
        expiresAt,
        request,
        // Anything but an empty list counts: an older or a damaged answer must not read as clean.
        tainted: !(Array.isArray(taintedBy) && taintedBy.length === 0),
        thread: threadId,
    };
};

/** An address on a card. */
const MAX_SHOWN_ADDRESS = 300;

/** The words around an element say who and what it is about: more of them stand on the card. */
const MAX_NEAR = 320;

const KINDS: Readonly<Record<string, string>> = { listbox: "the list", textbox: "the text field" };

/** How much of a quoted text stands on a card before the person asks for all of it. */
const MAX_QUOTE = 160;

/** Words whole, or cut in the middle, so that neither end can hide behind the length. */
const cutTo = (words: string, max: number): string => {
    const all = shown(words);

    return all.length <= max ? all : `${all.slice(0, Math.round(max * 0.65))} … ${all.slice(-Math.round(max * 0.3))}`;
};

const quoteOf = (words: string, isWhole: boolean, max = MAX_QUOTE): string => {
    const all = shown(words);

    return isWhole || all.length <= max ? `“${all}”` : `“${cutTo(words, max)}” (${String(all.length)} characters)`;
};

const linkOf = (address: string, isWhole: boolean): string => {
    const target = parseAddress(address);

    // `https://bank.example@evil.example` is a page of the second.
    return `, which leads to ${isWhole ? shown(address) : cutTo(address, MAX_SHOWN_ADDRESS)}${target?.username ? ` (the site ${target.hostname})` : ""}`;
};

/** A line in its two lengths. */
const inBoth = (word: (isWhole: boolean) => string): Line => {
    const cut = word(false);
    const whole = word(true);

    return cut === whole ? { text: cut } : { text: cut, whole };
};

const plainLineOf = (step: Step, element: PageElement | undefined, isWhole: boolean): string => {
    if (step.do === "back") {
        return "Go back to the page before";
    }

    if (step.do === "scroll") {
        return `Scroll ${step.direction}`;
    }

    if (element === undefined) {
        throw new Refusal(`There is no element ${String(step.ref)} on this page that can be used. Read the page again.`);
    }

    const quote = (words: string) => quoteOf(words, isWhole);
    // Which row, which dialog: two buttons of one name are told apart by what stands around them, or by their number.
    const which = [
        ...(element.place === "" ? [] : [`number ${element.place} of that name`]),
        ...(element.near === "" ? [] : [`next to ${quoteOf(element.near, isWhole, MAX_NEAR)}`]),
    ].join(", ");
    const target = `${KINDS[element.role] ?? `the ${element.role}`} ${element.name === "" ? "without a name" : quote(element.name)}${which === "" ? "" : ` (${which})`}`;

    if (step.do === "select") {
        return `Choose ${quote(step.option)} in ${target}`;
    }

    const sends = element.sendsTo === "" ? "" : `Send a form to ${shown(element.sendsTo)}: `;

    if (step.do === "click") {
        const state = element.detail === "" ? "" : `, which is ${element.detail} now`;

        return `${element.submits ? "" : sends}Click ${target}${element.role === "link" && element.detail !== "" ? linkOf(element.detail, isWhole) : state}`;
    }

    if (step.submit && !element.submits) {
        throw new Refusal("That field has no form to send. Type without `submit`, read the page again and use its button.");
    }

    const before = step.submit ? sends : "";
    const after = step.submit ? ", then send the form" : "";

    if (!element.filled) {
        return `${before}Type ${quote(step.text)} into ${target}${after}`;
    }

    return step.text === "" ? `${before}Delete everything in ${target}${after}` : `${before}Replace everything in ${target} with ${quote(step.text)}${after}`;
};

const lineOf = (step: Step, element: PageElement | undefined): Line => inBoth((isWhole) => plainLineOf(step, element, isWhole));

/** What an element is after a step of ours was done on it, so that the next step on it is held to that and not to what it was before. */
const afterStep = (step: Step, element: PageElement): PageElement => {
    if (step.do === "type") {
        return { ...element, filled: step.text !== "" };
    }

    if (step.do === "click" && element.role !== "link" && element.detail !== "") {
        return { ...element, detail: element.detail === "off" || element.role === "radio" ? "on" : "off" };
    }

    return element;
};

const REASONS: Readonly<Record<string, string>> = {
    ambiguous: "The list has more than one option of that name, so none was chosen. Ask the user.",
    changed: "The page changed since the user agreed, so the rest was not done. Read it again.",
    covered: "Something else is on top of the element, so it was not used. Read the page again.",
    download: "That link saves a file, which agents do not do here. Ask the user.",
    "new-tab": "That opens another tab, which agents do not use here. Ask the user.",
    "no-option": "The list has no such option.",
    "not-allowed": "That element takes no text.",
    stale: "The page changed since it was read, so nothing was done. Read it again.",
};

/**
 * The page as text. Only of the site the person said yes to: another one they allowed has its own mode, and its own question. With `address` only that page:
 * the script in it looks at the address before it reads anything.
 */
const reading = async (
    call: Call,
    { address, host }: { address?: string; host: string },
    ports: AgentPorts,
    aborted: AbortSignal,
): Promise<{ document: string; output: string }> => {
    const page = await ports.pageOf(call.thread);

    if ("refused" in page) {
        throw new Refusal(page.refused);
    }

    if (page.host !== host) {
        throw new Refusal(`The page went on to ${page.host}, so it was not read. Use ${READ} to ask for it.`);
    }

    const answer = await ports.inPage(page, { do: "read", maxChars: MAX_PAGE_CHARS, ...(address !== undefined && { address }) }, aborted);
    const after = await ports.pageOf(call.thread);

    const read = answer.ok && "document" in answer ? parseAddress(answer.address) : undefined;

    // The page can have moved on while it was read: what came back is kept only when it says itself that it is of this site, and of the page that was asked
    // about, and the tab is still there.
    if (
        !answer.ok ||
        !("document" in answer) ||
        read?.host !== host ||
        (address !== undefined && read.href.split("#", 1)[0] !== address.split("#", 1)[0]) ||
        "refused" in after ||
        after.host !== host
    ) {
        throw new Refusal("The page moved on while it was read. Read it again.");
    }

    return { document: answer.document, output: `Page: ${answer.title}\nAddress: ${plainAddress(read)}\n\n${answer.text}` };
};

/** What a signed answer says beside its ids. */
interface CallResult {
    decision?: string;
    error?: string;
    output?: string;
    status: "completed" | "denied" | "failed";
}

export interface AgentBrowser {
    /** Ends one call, which is over in the chat: its question goes, and no step of it is done any more. */
    end: (callId: string) => void;
    /** Does one call and signs its answer. Rejects for an envelope that is not the backend's: that is refused, never answered. */
    execute: (signed: { envelope: string; signature: string }) => Promise<{ payload: string; signature: string }>;
    /** Ends what runs and what waits; everything after it is refused. */
    stop: () => void;
}

/** A call and what ends it: Stop here, Stop in the chat, or its time. */
interface Running extends Call {
    /** Aborts with the first of them. */
    over: AbortSignal;
}

export const createAgentBrowser = (pairing: { deviceId: string; secret: string }, ports: AgentPorts): AgentBrowser => {
    const stopped = new AbortController();
    /** The document each chat's agent last read: its numbers are of that one. */
    const documents = new Map<string, string>();
    const seen = new Set<string>();
    /** One call after the other: two at once would share a tab, and two questions would cover each other. */
    let last: Promise<unknown> = Promise.resolve();

    const running = new Map<string, AbortController>();

    /** Why the call may do nothing more. */
    const endOf = (call: Running): string | undefined => {
        if (stopped.signal.aborted) {
            return "The user stopped agents in this browser. Do not try again unless they ask.";
        }

        return call.over.aborted || ports.now() >= call.expiresAt - ANSWER_MARGIN_MS ? "The time for this call is over." : undefined;
    };

    const assertGoing = (call: Running) => {
        const ended = endOf(call);

        if (ended !== undefined) {
            throw new Refusal(ended);
        }
    };

    /** From here on something happens: only while the chat still waits for this call. */
    const begin = async (call: Running): Promise<void> => {
        assertGoing(call);

        if (!(await ports.begin(call.callId))) {
            throw new Refusal("The call is over in the chat, so nothing was done.");
        }

        assertGoing(call);
    };

    /** Asks, unless it need not, and returns how the call was decided. A no ends the call. */
    const decide = async (
        call: Running,
        site: { address: string; host: string; mode: SiteMode | undefined },
        lines: Line[],
        mustAsk: boolean,
    ): Promise<"once" | "rule"> => {
        if (!mustAsk && !call.tainted && site.mode === "read") {
            return "rule";
        }

        ports.prompting(call.callId);

        const answer = await ports.ask(
            {
                address: cutTo(site.address, MAX_SHOWN_ADDRESS),
                agent: shown(call.agent),
                ...(site.mode === undefined && { allowSite: { origin: originPattern(site.host) } }),
                chat: shown(call.chat),
                host: site.host,
                id: call.callId,
                lines,
                tainted: call.tainted,
                thread: call.thread,
            },
            call.expiresAt - ANSWER_MARGIN_MS,
            call.over,
        );

        if (!answer.allowed && answer.reason !== "stopped") {
            throw new Denial(answer.reason);
        }

        assertGoing(call);

        if (!answer.allowed) {
            throw new Denial(answer.reason);
        }

        if (site.mode === undefined && !(await ports.saveSite(site.host, answer.mode ?? "ask"))) {
            throw new Refusal("The user switched agents in this browser off.");
        }

        return "once";
    };

    const open = async (call: Running, address: string): Promise<{ decision: string; output: string }> => {
        const site = siteOf(address);

        if ("refused" in site) {
            throw new Refusal(site.refused);
        }

        const decision = await decide(
            call,
            { address: "", host: site.host, mode: await ports.modeOf(site.host) },
            [inBoth((isWhole) => `Open ${isWhole ? shown(site.url.href) : cutTo(site.url.href, MAX_SHOWN_ADDRESS)} and read the page`)],
            false,
        );

        // The browser's word, after the answer: a yes without its permission is a no.
        if ((await ports.modeOf(site.host)) === undefined) {
            throw new Denial("denied");
        }

        await begin(call);
        await ports.openIn(call.thread, site.url, call.over);
        assertGoing(call);

        const { document, output } = await reading(call, site, ports, call.over);

        documents.set(call.thread, document);

        return { decision, output };
    };

    const currentPage = async (call: Call): Promise<AgentPage> => {
        const page = await ports.pageOf(call.thread);

        if ("refused" in page) {
            throw new Refusal(page.refused);
        }

        return page;
    };

    const read = async (call: Running): Promise<{ decision: string; output: string }> => {
        const page = await currentPage(call);
        const decision = await decide(call, { ...page, address: page.url.href }, [{ text: "Read the page" }], false);

        await begin(call);

        const { document, output } = await reading(
            call,
            // A yes is for the page on the card, and it can go on by itself up to the last moment.
            { host: page.host, ...(decision === "once" && { address: page.url.href }) },
            ports,
            call.over,
        );

        documents.set(call.thread, document);

        return { decision, output };
    };

    const act = async (call: Running, steps: Step[]): Promise<{ decision: string; output: string }> => {
        const page = await currentPage(call);
        const document = documents.get(call.thread);

        if (document === undefined) {
            throw new Refusal("Read the page first.");
        }

        const references = [...new Set(steps.flatMap((step) => ("ref" in step ? [step.ref] : [])))];
        const looked = await ports.inPage(page, { do: "look", document, refs: references }, call.over);

        if (!looked.ok || !("elements" in looked)) {
            throw new Refusal(REASONS.stale ?? "");
        }

        const elements = new Map(references.map((ref, index) => [ref, looked.elements[index] ?? undefined]));
        const lines = steps.map((step) => lineOf(step, "ref" in step ? elements.get(step.ref) : undefined));
        const decision = await decide(call, { ...page, address: page.url.href }, [...lines, { text: "Read the page afterwards" }], true);

        await begin(call);

        let done = 0;
        let problem: string | undefined;

        for (const step of steps) {
            problem = endOf(call);

            if (problem !== undefined) {
                break;
            }

            // Judged again before every step: the step before may have led to another site.

            const now = await ports.pageOf(call.thread);

            if ("refused" in now || now.host !== page.host) {
                problem = "The page went to another site, so the rest was not done.";
                break;
            }

            if (step.do === "back") {
                // Back from the page on the card, and from no other. Nothing is looked at: only whether it is still that one.
                const still = await ports.inPage(now, { do: "look", document, refs: [] }, call.over);

                if (!still.ok) {
                    problem = REASONS.changed;
                    break;
                }

                await ports.goBack(now, call.over);
            } else {
                const expect = "ref" in step ? elements.get(step.ref) : undefined;

                const answer = await ports.inPage(now, { do: "step", document, step, ...(expect !== undefined && { expect }) }, call.over);

                if (!answer.ok) {
                    problem = endOf(call) ?? REASONS[answer.reason];
                    break;
                }

                if (expect !== undefined && "ref" in step) {
                    elements.set(step.ref, afterStep(step, expect));
                }
            }

            done += 1;
        }

        documents.delete(call.thread);

        const said = problem === undefined ? "" : `Only ${String(done)} of ${String(steps.length)} steps were done. ${problem}\n\n`;

        try {
            assertGoing(call);

            const { document: next, output } = await reading(call, { host: page.host }, ports, call.over);

            documents.set(call.thread, next);

            return { decision, output: said + output };
        } catch (error) {
            if (!(error instanceof Refusal)) {
                throw error;
            }

            // The steps were done, so this is no failure: a page that went elsewhere is only not read.
            return { decision, output: `${said || "The steps were done. "}${error.message}` };
        }
    };

    const perform = async (call: Running): Promise<CallResult> => {
        try {
            // It may have waited behind another call's question.
            assertGoing(call);

            const { request } = call;
            const handlers = {
                [ACT]: async () => await act(call, "steps" in request ? request.steps : []),
                [OPEN]: async () => await open(call, "address" in request ? request.address : ""),
                [READ]: async () => await read(call),
            };
            const { decision, output } = await handlers[request.tool]();

            return { decision, output, status: "completed" };
        } catch (error) {
            if (error instanceof Denial) {
                return { decision: error.reason === "timeout" ? "timeout" : "denied", status: "denied" };
            }

            // A browser error can quote an address: only our own words go out.
            return { error: error instanceof Refusal ? error.message : "The browser could not do it.", status: "failed" };
        }
    };

    return {
        end: (callId) => {
            running.get(callId)?.abort();
        },
        execute: async ({ envelope, signature }) => {
            if (!(await verifyDevicePayload(pairing.secret, "call", envelope, signature))) {
                throw new Refusal("the call is not signed for this browser");
            }

            const call = readCall(envelope, pairing.deviceId, ports.now());

            if (seen.has(call.callId)) {
                throw new Refusal("the call was already taken");
            }

            seen.add(call.callId);

            const ended = new AbortController();
            const timer = setTimeout(
                () => {
                    ended.abort();
                },
                call.expiresAt - ANSWER_MARGIN_MS - ports.now(),
            );

            running.set(call.callId, ended);

            const turn = last.then(async () => await perform({ ...call, over: AbortSignal.any([stopped.signal, ended.signal]) }));

            last = turn;

            const result = await turn;

            clearTimeout(timer);
            running.delete(call.callId);

            const payload = JSON.stringify({ ...result, callId: call.callId, deviceId: pairing.deviceId, kind: "result", v: 1 });

            return { payload, signature: await signDevicePayload(pairing.secret, "result", payload) };
        },
        stop: () => {
            stopped.abort();
        },
    };
};

/** The signed list of what this browser offers; empty while it is switched off. */
export const signedManifest = async (
    pairing: { deviceId: string; secret: string },
    tools: typeof TOOLS | readonly [],
    now: number,
): Promise<{ payload: string; signature: string }> => {
    const payload = JSON.stringify({ deviceId: pairing.deviceId, issuedAt: now, kind: "manifest", tools, v: 1 });

    return { payload, signature: await signDevicePayload(pairing.secret, "manifest", payload) };
};

export const signedProgress = async (
    pairing: { deviceId: string; secret: string },
    callId: string,
    phase: "prompting" | "running",
    now: number,
): Promise<{ payload: string; signature: string }> => {
    const payload = JSON.stringify({ callId, deviceId: pairing.deviceId, issuedAt: now, kind: "progress", phase, v: 1 });

    return { payload, signature: await signDevicePayload(pairing.secret, "progress", payload) };
};
