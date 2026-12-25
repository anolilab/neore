/**
 * `neore code` as a full-screen program: it owns the agent, the sessions, the message being written and the screen, and turns
 * what arrives (keys, frames of the agent, signals) into the next frame. The parts are pure and next to this file; only this
 * one has effects.
 */
import { constants, homedir } from "node:os";
import { dirname } from "node:path";

import { EXIT } from "../../client";
import type { Context } from "../../commands";
import { shouldUseColor } from "../../render";
import { AcpConnection, AcpError, isRecord } from "../acp";
import type { AgentFeatures, AgentStart } from "../agent";
import { describeExit, GRACE_MS, handshake, launchAgent, QUESTION_TIMEOUT_MS } from "../agent";
import type { Verdict } from "../permission";
import { verdictsOf } from "../permission";
import type { AgentProcess } from "../process";
import { secretValues } from "../secrets";
import { Redactor } from "../transcript";
import type { CommandName } from "./commands";
import { completeCommand, HELP, readCommand } from "./commands";
import { Composer } from "./composer";
import type { Setting } from "./conversation";
import { Conversation, settingsOf } from "./conversation";
import { gitBranch } from "./git-branch";
import type { InputEvent, Key } from "./keys";
import { KeyDecoder, MAX_PASTE } from "./keys";
import type { PanelPress } from "./panel";
import { Panel } from "./panel";
import { PermissionView, Quiet, readRequest } from "./permission-view";
import { readProcesses } from "./processes";
import type { Size } from "./questions";
import { Questions } from "./questions";
import { ASK_BACKGROUND, Screen } from "./screen";
import type { SavedSession } from "./store";
import { CodeStore } from "./store";
import type { Role, Theme } from "./style";
import { colorLevel } from "./style";
import type { StopSignal, Terminal } from "./terminal";
import { label } from "./text";
import type { TranscriptOptions } from "./transcript-view";
import { readable, TranscriptView } from "./transcript-view";
import type { ViewState } from "./view";
import { viewFrame } from "./view";

/** A terminal that has not said where its cursor is after this long cannot confirm what it shows: the line client takes over. */
export const PROBE_MS = 5000;
/** A question the terminal has not answered is asked again after this long (the answer may have gone to a shell). */
const ASK_AGAIN_MS = 3000;
/** The rest of a key sequence follows its Escape at once, also over a slow line. */
const ESCAPE_MS = 100;
/** After this long what has arrived of a paste is shown, and after the second one with nothing more its end is not coming. */
const PASTE_MS = 3000;
const PASTE_END_MS = 30_000;
const CTRL_C = "\u{3}";
/** At most this often is the screen drawn, and never so often that drawing takes more than a quarter of the time. */
const MIN_FRAME_MS = 40;
const MAX_FRAME_MS = 1000;
const PROCESS_REFRESH_MS = 2000;
/** The most text a terminal is sure to take for its clipboard, in bytes before encoding. */
const MAX_COPY = 74_000;
const MAX_QUEUE = 20;
/** An agent that takes longer than this to end is worth a word on the ordinary screen. */
const SLOW_STOP_MS = 700;

const NOT_FOUND = -32_002;

/** 128 and the number of the signal, as a shell counts it. SIGUSR2 has another number on each system. */
const codeOf = (signal: StopSignal): number => 128 + constants.signals[signal];
const HUNG_UP = 129;

/** Whether this terminal can hold the full-screen UI. A `dumb` or unnamed one (outside Windows) cannot place text. */
export const canUseUi = (context: Pick<Context, "code" | "io" | "stdinIsTTY">): boolean => {
    const { code: host, io, stdinIsTTY } = context;
    const term = io.env["TERM"] ?? "";
    const { columns, rows } = host.terminal?.size() ?? { columns: 0, rows: 0 };

    return stdinIsTTY && io.stdout.isTTY === true && columns > 0 && rows > 0 && term !== "dumb" && (term !== "" || host.platform === "win32");
};

interface Turn {
    isCancelled: boolean;
    startedAt: number;
}

interface OpenSession {
    conversation: Conversation;
    title: string;
    view: TranscriptView;
}

interface OpenRequest {
    /** `note` stands in the transcript for the words of a person who answered. */
    answer: (verdict: "allow" | "cancelled" | "decline", note?: string) => void;
    view: PermissionView;
}

const elapsed = (ms: number): string => {
    const seconds = Math.max(0, Math.floor(ms / 1000));

    return seconds < 60 ? `${String(seconds)} s` : `${String(Math.floor(seconds / 60))} min ${String(seconds % 60)} s`;
};

const ago = (ms: number): string => {
    const minutes = Math.max(0, Math.floor(ms / 60_000));

    if (minutes < 60) {
        return `${String(minutes)} min ago`;
    }

    return minutes < 48 * 60 ? `${String(Math.floor(minutes / 60))} h ago` : `${String(Math.floor(minutes / 1440))} days ago`;
};

const shortFolder = (folder: string): string => {
    const home = homedir();

    return folder === home || folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
};

/** Says how a turn ended when it was not with an answer, and whether what waits may be sent. */
const isFinished = (conversation: Conversation, answer: unknown): boolean => {
    const result = isRecord(answer) ? answer : {};
    const { _meta: meta, stopReason } = result;

    if (stopReason === "cancelled") {
        conversation.note("Cancelled.");

        return false;
    }

    if (isRecord(meta) && isRecord(meta["neore/turnFailed"])) {
        conversation.note("The turn failed. You can send the message again.", true);

        return false;
    }

    if (stopReason === "max_turn_requests") {
        conversation.note('The agent stopped at its limit of model calls for one message. Write "continue" to go on.');

        return false;
    }

    if (stopReason === "max_tokens") {
        conversation.note("The answer was cut off at the model's output limit.");
    }

    return true;
};

export class CodeApp {
    private agent: AgentProcess | undefined;

    private branch: string | undefined;

    private composer = new Composer();

    private readonly connection: AcpConnection;

    private readonly decoder = new KeyDecoder();

    /** The drawing that is planned, or how it is called off. */
    private planned: (() => void) | undefined;

    private readonly exit = Promise.withResolvers<number>();

    /** What the exit code is when the person leaves: 1 once the agent has gone by itself. */
    private exitCode: number = EXIT.ok;

    private features: AgentFeatures = { canLoad: false, hasProcesses: false };

    /** A word about the last key, until the next one. */
    private flash: { role: Role; text: string } | undefined;

    private frameMs = MIN_FRAME_MS;

    private hasCrashed = false;

    private isLeaveArmed = false;

    private isPasteStalled = false;

    private isUnfolded = false;

    private lastFrameAt = 0;

    /** The size the terminal itself has reported, when a question was answered since the last resize. The system's may be wrong. */
    private measured: Size | undefined;

    /** Waits for the terminal's first answer; nothing once it came. */
    private onProbed: ((isLatest: boolean, size: Size | undefined) => void) | undefined;

    private panel: { kind: "effort" | "mode" | "model" | "processes" | "sessions"; list: Panel } | undefined;

    private phase: "gone" | "leaving" | "ready" | "starting" = "starting";

    private readonly questions: Questions;

    /** What a key has to wait for before it answers a permission request. */
    private readonly quiet = new Quiet();

    private queue: string[] = [];

    private readonly redactor: Redactor;

    private readonly requests: OpenRequest[] = [];

    private readonly screen: Screen;

    private readonly secrets: string[];

    private session: OpenSession = { conversation: new Conversation(""), title: "", view: new TranscriptView() };

    private readonly sessions = new Map<string, OpenSession>();

    private readonly store: CodeStore;

    /** Called off when more input settles it: a lone Escape, an unfinished paste. */
    private stopFlush: (() => void) | undefined;

    private readonly theme: Theme;

    private turn: Turn | undefined;

    public constructor(
        private readonly context: Context,
        private readonly terminal: Terminal,
        private readonly start: AgentStart,
    ) {
        const { env, stdout } = context.io;

        this.secrets = Object.values(start.keys);
        this.redactor = new Redactor(this.secrets);
        this.store = new CodeStore(dirname(context.configFile), context.code.cwd, [...this.secrets, ...secretValues(env)], context.now);
        this.theme = { background: "unknown", level: colorLevel(env, shouldUseColor(stdout, env)) };
        this.screen = new Screen((text) => {
            terminal.write(text);
        });
        this.questions = new Questions((row, column) => {
            this.screen.ask(row, column);
        });
        this.connection = new AcpConnection((line) => this.agent?.write(line), {
            onNotification: (method, params) => {
                this.onNotification(method, params);
            },
            onRequest: async (method, params) => {
                if (method !== "session/request_permission" || !isRecord(params)) {
                    throw new AcpError(-32_601, "method not found");
                }

                return await this.onPermission(params);
            },
        });
    }

    /** Runs until the person leaves, a signal ends it or the agent cannot start. `undefined`: this terminal cannot hold the UI, and nothing was started. */
    public async run(): Promise<number | undefined> {
        const { code: host, io } = this.context;

        this.terminal.open({
            onContinue: () => {
                this.redraw();
            },
            onCrash: (error) => {
                this.onCrash(error);
            },
            onExit: () => {
                // Nothing waits for it any more, so it is not asked first. It is a no-op for an agent that has ended.
                this.agent?.kill();
            },
            onInput: (text) => {
                this.onInput(text);
            },
            onResize: () => {
                this.measured = undefined;
                this.plan();
            },
            onStop: (signal) => {
                this.leave(codeOf(signal));
            },
        });

        const restore = host.onInterrupt(() => {
            this.interrupt();
        });
        const onReaderGone = (): void => {
            if (!this.isLeaving) {
                this.leave(HUNG_UP);
            }
        };

        host.stdoutClosed.addEventListener("abort", onReaderGone, { once: true });

        try {
            this.draw();

            if (!(await this.probe())) {
                return undefined;
            }

            // Left before the agent was started: there is nothing to end.
            const started = this.phase === "leaving" ? undefined : this.live();
            const code = await this.exit.promise;
            // A terminal that hung up shows nothing, and writing to it would fail.
            const say = (line: string): void => {
                if (code !== HUNG_UP) {
                    io.stderr.write(`${line}\n`);
                }
            };

            this.terminal.close();
            await this.stopAgent(code, say);

            const failure = await started;

            if (failure) {
                say(`error: ${failure}`);
            } else if (this.features.canLoad && this.session.title !== "") {
                say("This session is saved. To go on with it: neore code, then /sessions.");
            }

            return code;
        } finally {
            this.terminal.close();
            this.terminal.release();
            restore();
            host.stdoutClosed.removeEventListener("abort", onReaderGone);
        }
    }

    private get isLeaving(): boolean {
        return this.phase === "leaving";
    }

    private get options(): TranscriptOptions {
        return { isUnfolded: this.isUnfolded, redactor: this.redactor, secrets: this.secrets };
    }

    private get size(): { columns: number; rows: number } {
        const { columns, rows } = this.terminal.size();
        const { columns: realColumns, rows: realRows } = this.measured ?? { columns: Infinity, rows: Infinity };

        return { columns: Math.max(4, Math.min(columns || 80, realColumns)), rows: Math.max(3, Math.min(rows || 24, realRows)) };
    }

    /** Whether the terminal says where its cursor is. Without that a permission request cannot be known to be on the screen. */
    private async probe(): Promise<boolean> {
        const answered = Promise.withResolvers<boolean>();
        const stop = this.context.code.after(PROBE_MS, () => {
            answered.resolve(false);
        });

        this.onProbed = (_isLatest, size) => {
            this.onProbed = undefined;
            this.measured = size;
            answered.resolve(true);
        };
        this.terminal.write(ASK_BACKGROUND);
        this.questions.put(this.onProbed);
        this.exit.promise.then(() => answered.resolve(true)).catch(() => {});

        const isAnswered = await answered.promise;

        stop();

        return isAnswered;
    }

    /** Starts the agent and opens a session. Returns why that failed, for the ordinary screen, or nothing. */
    private async live(): Promise<string> {
        const { code: host, io } = this.context;
        const agent = launchAgent(host, io.env, this.start.file, {
            // Shown as the agent's log, never read.
            stderr: (text) => {
                this.session.conversation.log(text);
                this.plan();
            },
            stdout: (text) => {
                this.connection.receiveText(text);
            },
        });

        this.agent = agent;
        this.inBackground(this.watchAgent(agent));

        try {
            const [history, branch] = await Promise.all([this.store.history().catch(() => []), gitBranch(host.cwd)]);
            const draft = this.composer.text;

            this.branch = branch;
            this.composer = new Composer(history);
            this.composer.set(draft);
            this.features = await handshake(agent, this.connection, this.start.keys);
            await this.openNew(this.session.conversation);

            if (this.isLeaving) {
                return "";
            }

            this.phase = "ready";
            this.plan();
            this.sendNext();

            return "";
        } catch (error) {
            // Left while it started: nothing failed.
            if (this.isLeaving) {
                return "";
            }

            const words = error instanceof Error ? error.message : String(error);
            // What the agent said before it ended is the reason more often than not.
            const said = this.session.conversation.blocks
                .flatMap((block) => (block.kind === "log" ? [readable(block.text, this.options).trim()] : []))
                .join("\n");

            this.leave(EXIT.error);

            return [
                label(readable(words, this.options), 2000),
                ...said
                    .split("\n")
                    .filter(Boolean)
                    .map((line) => `| ${line}`),
            ].join("\n");
        }
    }

    /** Ends the agent: it is asked first, and ended by force when it takes too long or the person presses Ctrl-C again. */
    private async stopAgent(code: number, say: (line: string) => void): Promise<void> {
        const { agent } = this;

        if (!agent) {
            return;
        }

        if (code !== EXIT.ok) {
            agent.terminate();
        }

        agent.endInput();

        const timers = [
            this.context.code.after(GRACE_MS, () => {
                agent.kill();
            }),
            this.context.code.after(SLOW_STOP_MS, () => {
                say("Stopping the agent. Ctrl-C ends it at once.");
            }),
        ];

        await agent.closed;

        for (const cancel of timers) {
            cancel();
        }
    }

    /** What is left when the agent ends by itself. */
    private async watchAgent(agent: AgentProcess): Promise<void> {
        const exit = await agent.closed;
        const words = describeExit(exit, this.start.file);

        this.connection.close(new Error(words));
        this.closeRequests();

        if (this.phase === "ready") {
            this.phase = "gone";
            this.exitCode = EXIT.error;
            this.panel = undefined;
            this.returnQueue();
            this.session.conversation.note(`${words} You can still read and copy. Ctrl-D leaves.`, true);
        }
    }

    /** For work nobody waits for: it tells its own failures, and what it changed is drawn when it is done. */
    private inBackground(work: Promise<void>): void {
        const draw = (): void => {
            this.plan();
        };

        work.then(draw).catch(draw);
    }

    /**
     * An error nobody caught, in a program that may be half broken. The commands of the agent run in process groups of their own, so
     * the agent has to end them: it is stopped as always, and by force only when that takes too long.
     */
    private onCrash(error: unknown): void {
        // One is told: what the first broke may go on failing until the agent has ended.
        if (!this.hasCrashed) {
            this.hasCrashed = true;
            this.context.io.stderr.write(`${readable(error instanceof Error ? (error.stack ?? error.message) : String(error), this.options)}\n`);
            // Nothing more is read: another frame could fail the same way.
            this.connection.close(new Error("The program failed."));
        }

        if (!this.isLeaving) {
            this.leave(EXIT.error);
        }
    }

    private leave(code: number): void {
        if (this.phase === "leaving") {
            // Asked again while the agent is ending: now by force.
            this.agent?.kill();

            return;
        }

        this.phase = "leaving";
        this.planned?.();
        this.closeRequests();
        this.exit.resolve(code);
    }

    /** Ctrl-C: the first in a turn cancels it, the next stops the agent. With no turn it empties the message, then leaves. */
    private interrupt(): void {
        if (this.phase === "leaving") {
            this.leave(130);
        } else if (this.turn) {
            if (this.turn.isCancelled) {
                this.leave(130);
            } else {
                this.cancelTurn();
            }
        } else if (this.panel) {
            this.panel = undefined;
        } else if (this.composer.text !== "") {
            this.composer.clear();
        } else if (this.isLeaveArmed || this.phase !== "ready") {
            this.leave(this.exitCode);
        } else {
            this.isLeaveArmed = true;
            this.flash = { role: "warn", text: "Press Ctrl-C again to leave" };
        }

        this.plan();
    }

    private cancelTurn(): void {
        this.turn &&= { ...this.turn, isCancelled: true };
        this.connection.notify("session/cancel", { sessionId: this.session.conversation.sessionId });
        this.closeRequests();
        this.returnQueue();
    }

    /** What waited to be sent goes back to the message: nothing is sent to an agent that was just stopped. */
    private returnQueue(): void {
        if (this.queue.length === 0) {
            return;
        }

        const text = [...this.queue, ...(this.composer.text === "" ? [] : [this.composer.text])].join("\n\n");

        this.queue = [];
        this.composer.set(text);
    }

    private onInput(text: string): void {
        this.stopFlush?.();
        this.stopFlush = undefined;

        if (this.isPasteStalled) {
            this.isPasteStalled = false;
            this.flash = undefined;
            this.plan();

            if (text === CTRL_C) {
                this.onEvents(this.decoder.endPaste());

                return;
            }
        }

        this.onEvents(this.decoder.read(text));

        if (this.decoder.isWaiting) {
            // Half of something that is still arriving: no moment for an answer.
            this.quiet.disturb(this.context.now());
            this.stopFlush = this.context.code.after(this.decoder.isPasting ? PASTE_MS : ESCAPE_MS, () => {
                this.onStall();
            });
        }
    }

    /** What was held back has waited long enough. A paste stays one, however long its next piece takes, until it was quiet for `PASTE_END_MS`. */
    private onStall(): void {
        const { isPasting } = this.decoder;

        this.onEvents(this.decoder.flush());

        if (!isPasting) {
            return;
        }

        // Ctrl-C is only a key now that the paste has stalled: in the middle of one it could be a part of it.
        this.isPasteStalled = true;
        this.flash = { role: "warn", text: "The paste has not ended yet. Ctrl-C ends it" };
        this.stopFlush = this.context.code.after(PASTE_END_MS, () => {
            this.isPasteStalled = false;
            this.flash = undefined;
            this.onEvents(this.decoder.endPaste());
            this.plan();
        });
        this.plan();
    }

    private onEvents(events: ReadonlyArray<InputEvent>): void {
        const typed = events.filter((event) => event.type !== "position" && event.type !== "background");

        for (const event of events) {
            if (this.phase === "leaving") {
                return;
            }

            if (event.type === "position") {
                this.questions.answer(event.row, event.column);
            } else if (event.type === "background") {
                this.theme.background = event.lightness > 0.5 ? "light" : "dark";
                this.plan();
            } else {
                this.onTyped(event, typed);
                // After it was judged: an answer has to come after a quiet moment, and disturbs the one before the next.
                this.quiet.disturb(this.context.now());
                this.plan();
            }
        }
    }

    private onTyped(event: InputEvent, typed: ReadonlyArray<InputEvent>): void {
        if (this.onGlobalKey(event)) {
            return;
        }

        const [request] = this.requests;

        if (request) {
            this.onRequestInput(request, event, typed.length === 1);

            return;
        }

        this.flash = undefined;
        this.isLeaveArmed = false;
        // A terminal that does not mark a paste sends its lines as typed ones: an Enter with more text right behind it is a line break.
        this.onMainInput(event, typed.indexOf(event) < typed.length - 1);
    }

    /** The keys that mean the same everywhere. */
    private onGlobalKey(event: InputEvent): boolean {
        if (event.type !== "key" || !event.ctrl || event.alt) {
            return false;
        }

        switch (event.name) {
            case "c": {
                this.interrupt();

                return true;
            }
            case "l": {
                this.redraw();

                return true;
            }
            case "z": {
                this.terminal.suspend();

                return true;
            }
            default: {
                return false;
            }
        }
    }

    private onRequestInput(request: OpenRequest, event: InputEvent, isAlone: boolean): void {
        if (event.type !== "key" && event.type !== "text") {
            return;
        }

        const press = event.type === "key" ? request.view.press(event, isAlone, this.context.now()) : request.view.type(event.text);

        if (press === "allow" || press === "decline") {
            request.answer(press);
        } else if (press === "moved") {
            // At once and not with the next frame: a page that is never drawn is a page not read.
            this.draw();
        }
    }

    private onMainInput(event: InputEvent, hasMore: boolean): void {
        if (this.panel) {
            this.onPanelInput(this.panel, event);

            return;
        }

        if (event.type === "text") {
            this.insert(event.text);
        } else if (event.type === "paste") {
            this.insert(event.text.slice(0, MAX_PASTE));
        } else if (event.type === "key" && !this.onScrollKey(event)) {
            this.onWritingKey(event, hasMore);
        }
    }

    private insert(text: string): void {
        if (!this.composer.insert(text)) {
            this.flash = { role: "bad", text: "The message is full: the rest was left out" };
        }
    }

    private onScrollKey(key: Key): boolean {
        const { conversation, view } = this.session;

        if (key.name === "escape" || (key.name === "end" && key.ctrl)) {
            view.toEnd();

            return true;
        }

        if (key.name === "home" && key.ctrl) {
            view.toStart(conversation.blocks);

            return true;
        }

        const { columns, rows } = this.size;
        const height = Math.max(1, rows - 3);
        const isHeld = key.shift === true || key.alt === true;
        const moves: Record<string, number | undefined> = {
            down: isHeld ? 1 : undefined,
            pagedown: height - 1,
            pageup: 1 - height,
            up: isHeld ? -1 : undefined,
        };
        const move = moves[key.name];

        if (move === undefined) {
            return false;
        }

        view.scroll(conversation.blocks, move, columns, height, this.options);

        return true;
    }

    private onWritingKey(key: Key, hasMore: boolean): void {
        const { composer } = this;

        if (key.ctrl && key.name === "o") {
            this.isUnfolded = !this.isUnfolded;
        } else if (key.ctrl && key.name === "d" && composer.text === "") {
            this.leave(this.exitCode);
        } else if (key.name === "up" && composer.text === "" && this.queue.length > 0) {
            composer.set(this.queue.pop() ?? "");
        } else if (key.name === "tab" && !key.shift) {
            composer.set(completeCommand(composer.text) ?? composer.text);
        } else if (key.name === "enter" && !key.alt && !key.shift) {
            if (hasMore) {
                composer.insert("\n");
            } else {
                this.submit();
            }
        } else {
            composer.press(key, Math.max(2, this.size.columns - 2));
        }
    }

    private submit(): void {
        if (this.composer.text.trim() === "") {
            return;
        }

        const written = readCommand(this.composer.text);

        if (written.kind === "unknown") {
            this.flash = { role: "bad", text: "Not a command (/help lists them). To send it, start with a space" };

            return;
        }

        if (written.kind === "command") {
            this.composer.submit();
            this.command(written.name, written.argument);

            return;
        }

        if (this.phase === "gone") {
            this.flash = { role: "bad", text: "The agent has stopped: nothing can be sent" };

            return;
        }

        if (this.queue.length >= MAX_QUEUE) {
            this.flash = { role: "bad", text: "Too many messages wait already" };

            return;
        }

        const text = this.composer.submit();

        this.store.remember(text).catch(() => {
            this.flash = { role: "bad", text: "The history could not be saved" };
        });
        this.queue.push(text);
        this.sendNext();
    }

    /** Sends the message that has waited longest, when the agent is free. */
    private sendNext(): void {
        if (this.phase === "ready" && !this.turn && this.queue.length > 0) {
            this.inBackground(this.runTurn(this.queue.shift() ?? ""));
        }
    }

    private async runTurn(text: string): Promise<void> {
        const startedAt = this.context.now();
        const { session } = this;
        const { conversation, view } = session;

        this.turn = { isCancelled: false, startedAt };
        conversation.person(text);
        view.toEnd();
        session.title ||= this.store.titleOf(text);
        this.listSession(session);
        this.tick(startedAt);

        let isDone = false;

        try {
            const answer = await this.connection.request("session/prompt", { prompt: [{ text, type: "text" }], sessionId: conversation.sessionId });

            isDone = isFinished(conversation, answer);
        } catch (error) {
            // An agent that ended is told by `watchAgent`.
            if (error instanceof AcpError) {
                this.agentError(conversation, "The agent did not take the message:", error);
            }
        }

        conversation.endTurn();
        this.closeRequests();
        this.turn = undefined;
        this.listSession(session);

        if (isDone) {
            this.sendNext();
        } else {
            this.returnQueue();
        }

        this.plan();
        // The agent may have changed it.
        this.branch = await gitBranch(this.context.code.cwd);
        this.plan();
    }

    /** An error the agent answered with: our words, then its own behind its margin. */
    private agentError(conversation: Conversation, words: string, error: unknown): void {
        conversation.note(words, true);
        conversation.log(error instanceof Error ? error.message : String(error));
        this.plan();
    }

    /** Draws once a second while a turn runs: the time it takes is on the screen. */
    private tick(startedAt: number): void {
        this.context.code.after(1000, () => {
            if (this.turn?.startedAt !== startedAt) {
                return;
            }

            this.plan();
            this.tick(startedAt);
        });
    }

    /** Opens a session on the agent, shown in `conversation`, and turns to it. */
    private async openNew(conversation: Conversation): Promise<OpenSession> {
        const answer = await this.connection.request("session/new", { cwd: this.context.code.cwd, mcpServers: [] });
        const created = isRecord(answer) ? answer : {};
        const { sessionId } = created;

        if (typeof sessionId !== "string") {
            throw new TypeError("The agent did not open a session.");
        }

        conversation.open(sessionId, settingsOf(created) ?? []);

        const session: OpenSession = { conversation, title: "", view: new TranscriptView() };

        this.sessions.set(sessionId, session);
        this.session = session;

        return session;
    }

    private async newSession(): Promise<void> {
        try {
            const session = await this.openNew(new Conversation(""));

            session.conversation.note("A new session. The earlier one is kept: /sessions");
        } catch (error) {
            this.agentError(this.session.conversation, "A new session could not be opened:", error);
        }
    }

    private async resume(id: string, title: string): Promise<void> {
        const known = this.sessions.get(id);

        if (known) {
            this.session = known;

            return;
        }

        const session: OpenSession = { conversation: new Conversation(id), title, view: new TranscriptView() };

        // The agent repeats the conversation before it answers.
        session.conversation.isReplaying = true;
        this.sessions.set(id, session);
        this.flash = { role: "accent", text: "Opening the session" };

        try {
            const answer = await this.connection.request("session/load", { cwd: this.context.code.cwd, mcpServers: [], sessionId: id });
            const loaded = isRecord(answer) ? answer : {};
            const meta = loaded["_meta"];

            session.conversation.isReplaying = false;
            session.conversation.endTurn();
            session.conversation.settings = settingsOf(loaded) ?? [];
            session.conversation.note(
                isRecord(meta) && isRecord(meta["neore/modelChanged"])
                    ? "The session is open again. The model it used is not offered any more: see the status line for the one it uses now."
                    : "The session is open again.",
            );
            this.session = session;
        } catch (error) {
            this.sessions.delete(id);

            if (error instanceof AcpError && error.code === NOT_FOUND) {
                await this.store.forget(id).catch(() => {});
            }

            this.agentError(this.session.conversation, "The session could not be opened:", error);
        } finally {
            this.flash = undefined;
        }
    }

    /** Puts the session in the list of this folder, or renews its place there. */
    private listSession({ conversation, title }: OpenSession): void {
        if (this.features.canLoad) {
            this.store.touch(conversation.sessionId, title).catch(() => {
                this.flash = { role: "bad", text: "The list of sessions could not be saved" };
            });
        }
    }

    private command(name: CommandName, argument: string): void {
        const { conversation, view } = this.session;

        if (name === "quit") {
            this.leave(this.exitCode);

            return;
        }

        if (name === "help") {
            conversation.note(HELP);
            view.toEnd();

            return;
        }

        if (name === "copy") {
            this.copy();

            return;
        }

        if (this.phase !== "ready") {
            this.flash = { role: "bad", text: this.phase === "gone" ? "The agent has stopped" : "The agent is still starting" };

            return;
        }

        if (this.turn && (name === "new" || name === "sessions")) {
            this.flash = { role: "bad", text: "The agent is working: cancel with Ctrl-C first, or wait" };

            return;
        }

        switch (name) {
            case "new": {
                this.inBackground(this.newSession());
                break;
            }
            case "processes": {
                this.openProcesses();
                break;
            }
            case "sessions": {
                this.inBackground(this.openSessions());
                break;
            }
            default: {
                this.openSetting(name, argument);
            }
        }
    }

    private copy(): void {
        const answer = this.session.conversation.lastAnswer;
        const text = answer === undefined ? "" : readable(answer, this.options).trim();
        const size = Buffer.byteLength(text, "utf8");

        if (text === "") {
            this.flash = { role: "bad", text: "There is no answer to copy yet" };
        } else if (size > MAX_COPY) {
            this.flash = { role: "bad", text: "The answer is too long for a terminal's clipboard" };
        } else {
            this.screen.copy(text);
            this.flash = { role: "good", text: "Sent to your terminal's clipboard, if it allows that" };
        }
    }

    private openSetting(name: "effort" | "mode" | "model", argument: string): void {
        const setting = this.session.conversation.setting(name === "effort" ? "thought_level" : name);

        if (!setting) {
            this.flash = { role: "bad", text: `The agent offers no choice of ${name} here` };

            return;
        }

        if (argument !== "") {
            const wanted = argument.toLowerCase();
            const matches = setting.choices.filter((choice) => `${choice.name}\n${choice.value}`.toLowerCase().includes(wanted));
            const chosen =
                setting.choices.find((choice) => choice.value === argument || choice.name === argument) ?? (matches.length === 1 ? matches[0] : undefined);

            if (chosen) {
                this.inBackground(this.choose(setting, chosen.value));

                return;
            }
        }

        const list = new Panel(
            { empty: "Nothing is offered.", enter: "use it", title: `Choose the ${name}` },
            setting.choices.map((choice) => {
                return { name: readable(choice.name, this.options), value: choice.value, ...(choice.value === setting.current && { detail: "(in use)" }) };
            }),
            setting.current,
        );

        if (argument !== "") {
            list.type(argument);
        }

        this.panel = { kind: name, list };
    }

    private async choose(setting: Setting, value: string): Promise<void> {
        const { conversation } = this.session;
        const { sessionId } = conversation;

        try {
            const answer = await (setting.id === ""
                ? this.connection.request("session/set_mode", { modeId: value, sessionId })
                : this.connection.request("session/set_config_option", { configId: setting.id, sessionId, value }));

            // The older way answers with nothing: what was asked for holds.
            const asAsked = conversation.settings.map((known) => (known.id === "" ? { ...known, current: value } : known));
            const settings = (isRecord(answer) ? settingsOf(answer) : undefined) ?? asAsked;
            const isChanged = settings.some((known) => known.id === setting.id && known.current === value);

            conversation.settings = settings;
            this.flash = isChanged ? { role: "good", text: "Changed" } : { role: "bad", text: "The agent kept its setting" };
        } catch (error) {
            this.agentError(conversation, "The setting was not changed:", error);
        }
    }

    private async openSessions(): Promise<void> {
        if (!this.features.canLoad) {
            this.flash = { role: "bad", text: "This agent does not save sessions" };

            return;
        }

        let saved: SavedSession[] = [];

        try {
            saved = await this.store.sessions();
        } catch {
            this.flash = { role: "bad", text: "The list of sessions could not be read" };
        }

        // It took a moment to read: by then something else may have the screen.
        if (this.phase !== "ready" || this.turn) {
            return;
        }

        const now = this.context.now();
        const current = this.session.conversation.sessionId;
        const items = saved.map(({ at, id, title }) => {
            return { detail: id === current ? "(open now)" : ago(now - at), name: title === "" ? "(no title)" : readable(title, this.options), value: id };
        });

        this.panel = {
            kind: "sessions",
            list: new Panel({ empty: "No saved session of this folder.", enter: "open it", title: "Sessions of this folder" }, items),
        };
    }

    private openProcesses(): void {
        if (!this.features.hasProcesses) {
            this.flash = { role: "bad", text: "This agent runs no background processes" };

            return;
        }

        this.panel = { kind: "processes", list: new Panel({ canStop: true, empty: "No background process.", title: "Background processes" }, []) };
        this.watchProcesses(this.panel.list);
    }

    private async refreshProcesses(list: Panel): Promise<void> {
        const { conversation } = this.session;

        try {
            const answer = await this.connection.request("neore/processes", { sessionId: conversation.sessionId });

            list.update(readProcesses(answer, (text) => readable(text, this.options)));
        } catch (error) {
            if (this.panel?.list === list) {
                this.panel = undefined;
                this.agentError(conversation, "The processes could not be listed:", error);
            }
        }
    }

    /** Reads the list again every moment while it is open. */
    private watchProcesses(list: Panel): void {
        this.inBackground(this.refreshProcesses(list));
        this.context.code.after(PROCESS_REFRESH_MS, () => {
            if (this.panel?.list === list && this.phase === "ready") {
                this.watchProcesses(list);
            }
        });
    }

    private onPanelInput(panel: NonNullable<CodeApp["panel"]>, event: InputEvent): void {
        if (event.type === "text") {
            panel.list.type(event.text);

            return;
        }

        const press: PanelPress = event.type === "key" ? panel.list.press(event) : { kind: "ignored" };

        if (press.kind === "stop") {
            this.inBackground(this.stopProcess(press.value, panel.list));

            return;
        }

        if (press.kind !== "choose" && press.kind !== "close") {
            return;
        }

        this.panel = undefined;

        if (press.kind === "close") {
            return;
        }

        if (panel.kind === "sessions") {
            this.inBackground(this.resume(press.value, panel.list.nameOf(press.value)));

            return;
        }

        const setting = this.session.conversation.setting(panel.kind === "effort" ? "thought_level" : panel.kind);

        if (setting) {
            this.inBackground(this.choose(setting, press.value));
        }
    }

    private async stopProcess(id: string, list: Panel): Promise<void> {
        const { conversation } = this.session;

        this.flash = { role: "accent", text: "Stopping it" };

        try {
            await this.connection.request("neore/stopProcess", { id, sessionId: conversation.sessionId });
            this.flash = { role: "good", text: "It was told to stop" };
            await this.refreshProcesses(list);
        } catch (error) {
            this.flash = undefined;
            this.agentError(conversation, "The process was not stopped:", error);
        }
    }

    private onNotification(method: string, params: unknown): void {
        if (method !== "session/update" || !isRecord(params) || !isRecord(params["update"]) || typeof params["sessionId"] !== "string") {
            return;
        }

        this.sessions.get(params["sessionId"])?.conversation.update(params["update"]);
        this.plan();
    }

    private async onPermission(params: Record<string, unknown>): Promise<unknown> {
        const { conversation } = this.session;
        const verdicts = verdictsOf(params);

        // Only the turn that runs may ask, and only for its own session.
        if (!this.turn || this.turn.isCancelled || params["sessionId"] !== conversation.sessionId) {
            return verdicts.decline;
        }

        if (!verdicts.allow) {
            conversation.note("Declined without asking: the agent offered no way to allow it once, or more than one.", true);
            this.plan();

            return verdicts.decline;
        }

        const request = readRequest(params, (text) => this.redactor.whole(text));

        if ("refusal" in request) {
            conversation.note(`Declined without asking: ${request.refusal}.`, true);
            this.plan();

            return verdicts.decline;
        }

        return await this.askPerson(conversation, new PermissionView(request, shortFolder(this.context.code.cwd), this.quiet), verdicts);
    }

    private async askPerson(conversation: Conversation, view: PermissionView, verdicts: Verdict): Promise<unknown> {
        const answered = Promise.withResolvers<unknown>();
        const request: OpenRequest = {
            answer: (verdict, note) => {
                const index = this.requests.indexOf(request);

                if (index === -1) {
                    return;
                }

                this.requests.splice(index, 1);
                stop();

                if (verdict === "allow") {
                    this.quiet.allowed(this.context.now());
                }

                if (note !== undefined) {
                    conversation.note(note, true);
                } else if (verdict !== "cancelled") {
                    conversation.note(verdict === "allow" ? "You allowed it once." : "You declined it.");
                }

                answered.resolve(verdicts[verdict]);
                // The next request, or the ordinary screen.
                this.plan();
            },
            view,
        };
        const stop = this.context.code.after(QUESTION_TIMEOUT_MS, () => {
            request.answer("cancelled", "Declined: there was no answer within 5 minutes.");
        });

        this.requests.push(request);
        this.draw();

        return await answered.promise;
    }

    /** Every open request is withdrawn: the turn or the agent is over, or the person is leaving. */
    private closeRequests(): void {
        // An answer takes its request out of the list, so the list is not what is walked.
        while (this.requests[0]) {
            this.requests[0].answer("cancelled");
        }
    }

    /** Everything again: the size, the background or the program that had the terminal in between may have changed what is there. */
    private redraw(): void {
        this.screen.invalidate();
        this.questions.forget();
        this.requests[0]?.view.invalidate();

        if (this.onProbed) {
            this.questions.put(this.onProbed);
        }

        this.draw();
    }

    /** Draws soon: what changes in the meantime is drawn with it. */
    private plan(): void {
        if (this.planned || this.phase === "leaving") {
            return;
        }

        const wait = Math.max(0, this.lastFrameAt + this.frameMs - this.context.now());

        this.planned = this.context.code.after(wait, () => {
            this.draw();
        });
    }

    private draw(): void {
        this.planned?.();
        this.planned = undefined;

        if (this.phase === "leaving") {
            return;
        }

        const { columns, rows } = this.size;
        const [request] = this.requests;
        const before = performance.now();

        if (request) {
            this.drawRequest(request, columns, rows);
        } else {
            this.screen.draw(viewFrame(this.viewState(), columns, rows), columns, this.theme);
        }

        // Writing to a terminal waits for a slow line, so the time a frame took says how fast this one is.
        this.frameMs = Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, (performance.now() - before) * 3));
        this.lastFrameAt = this.context.now();
    }

    private drawRequest({ answer, view }: OpenRequest, columns: number, rows: number): void {
        const now = this.context.now();
        const frame = view.frame(columns, rows, now);

        if (!view.isWhole) {
            answer("decline", "Declined without asking: the request has characters that cannot be shown as they are in this window.");

            return;
        }

        // The cursor stands at the line that says how to allow, where a screen reader looks.
        this.screen.draw({ cursor: { column: 0, row: Math.max(0, rows - 3) }, rows: frame }, columns, this.theme);
        this.askTerminal(view);

        const rest = this.quiet.rest(now);

        // Only after that do the keys answer, and the view says so.
        if (rest > 0) {
            this.context.code.after(rest, () => {
                this.plan();
            });
        }
    }

    /** Has the terminal confirm what the permission view shows; asks again when no answer comes. */
    private askTerminal(view: PermissionView): void {
        const shown = view.takeQuestion();

        if (!shown) {
            return;
        }

        let isAnswered = false;

        const drawn = this.size;

        this.questions.put((isLatest, size) => {
            if (size && size.columns >= drawn.columns && size.rows >= drawn.rows) {
                isAnswered = true;
                view.confirm(shown, isLatest, this.context.now());
            } else {
                // Drawn for a window larger than the one that is there: a part was cut. It is laid out for the real one, and asked about again.
                this.measured = size;
                view.invalidate();
            }

            this.plan();
        });
        this.context.code.after(ASK_AGAIN_MS, () => {
            if (isAnswered || this.requests[0]?.view !== view || view.canAllow(this.context.now())) {
                return;
            }

            view.invalidate();
            this.plan();
        });
    }

    private viewState(): ViewState {
        const { conversation, view } = this.session;

        return {
            branch: this.branch,
            composer: this.composer,
            conversation,
            folder: shortFolder(this.context.code.cwd),
            message: this.flash ?? this.state(),
            panel: this.panel?.list,
            queue: this.queue,
            transcript: this.options,
            view,
        };
    }

    /** What is going on, in words. */
    private state(): { role: Role; text: string } {
        if (this.phase === "starting") {
            return { role: "accent", text: "Starting the agent" };
        }

        if (this.phase === "gone") {
            return { role: "bad", text: "The agent has stopped. Ctrl-D leaves" };
        }

        if (!this.turn) {
            return { role: "good", text: "Ready. /help lists commands and keys" };
        }

        return this.turn.isCancelled
            ? { role: "warn", text: "Cancelling. Ctrl-C again stops the agent" }
            : { role: "accent", text: `Working ${elapsed(this.context.now() - this.turn.startedAt)}. Ctrl-C cancels` };
    }
}
