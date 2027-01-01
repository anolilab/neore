/**
 * The coding-agents part of the local device window: register an agent, set its environment variables, start
 * a session in a folder, talk to it, stop it. Everything an agent wrote is rendered with `textContent`.
 * Variable values are typed here and never read back: the core returns names only.
 */
import type { CapabilityReport } from "@neore/ai/capabilities";
import { markUnseen, REQUEST_KINDS, UNSEEN_WARNING } from "@neore/ai/utils/unseen-text";

import type { HooksView } from "../../acp/hooks/types";
import { ORIGINS } from "../../acp/origin-prompts";
import type { PortRow } from "../../acp/preview/controller";
import type { ShareMark } from "../../acp/preview/share";
import type { ProcessRow } from "../../acp/processes";
import type { RegistryListing } from "../../acp/registry";
import type { SignInAttempt, SignInStatus } from "../../acp/sign-in";
import type { AcpConsent, AcpView, AcpWorktree, ImportSummary, NativeSessionView, PermissionView, SessionSnapshot, SessionSummary, ToolStatus } from "../../acp/types";
import type { InterruptedRestore, ResumeAction } from "../checkpoint-resume";
import type { TooLargeFolder } from "../checkpoints-too-large";
import { deletedNote } from "../saved-sessions";
import type { UnavailableRules } from "../types";
import type { CleanupWindow } from "./api";
import { newestOnly, restoreRows } from "./checkpoint-restores";
import { checkpointsAvailable, checkpointsConfirmation, checkpointsLabel as checkpointsText, tooLargeNotice } from "./checkpoints-text";
import type { CardAction } from "./cleanup-card";
import { CLEANUP_EMPTY, cleanupActionKey, cleanupRows, cleanupSignature, parseCleanupDate } from "./cleanup-card";
import { confirmThenUpdate } from "./confirm-then-update";
import { HooksPanelModel } from "./hooks-panel";
import { canImportSessions } from "./import-control";
import { isPageOpen, openPage, setPageNote } from "./pages";
import { allowButtons, approveAllIds, barSignature, groupBySession } from "./permission-bar";
import { previewTransitions } from "./preview-announce";
import { PROCESSES_POLL_MS, ProcessesPanelModel, rowText, stateText, statusText, stopLabel } from "./processes-panel";
import { PromptDrafts } from "./prompt-drafts";
import { PromptSubmit } from "./prompt-submit";
import type { QuestionBar } from "./question-card";
import { questionBar } from "./question-card";
import { REFUSED_PROMPT_MESSAGE, RefusedPrompts } from "./refused-prompts";
import { describeWith, scrollBox } from "./scroll-box";
import { openSetupPanel } from "./setup-panel";
import { rulesShown, switchRule, whyThingsWait } from "./unattended-rules";
import { OTHERS_SWITCH, switchOthers, switchUnattended } from "./unattended-switch";
import { fillUnseen } from "./unseen-dom";

const TOOL_LABELS: Record<ToolStatus, string> = {
    cancelled: "stopped",
    completed: "done",
    declined: "declined",
    failed: "failed",
    in_progress: "running",
    pending: "waiting",
};

const $ = <Element extends HTMLElement = HTMLElement>(id: string): Element => {
    const element = document.querySelector<Element>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

/** Electron prefixes a rejected invoke with this; the reason follows. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/u;
const NON_KEY = /[^a-z0-9]+/u;
const TRAILING_DASH = /-$/u;

/** Buttons on a bar that just changed stay disabled this long, so a click meant for the old bar cannot land on the new one. */
const CLICK_THROUGH_GUARD_MS = 800;

const state: {
    /** The agents' sign-ins (`start`), by key, as main last told: the link of a waiting one is shown, never kept anywhere else. */
    attempts: Record<string, SignInAttempt>;
    /** When the page last looked at each folder this run (`hostFilesLast`), by folder id. */
    filesLast: Record<string, number>;
    guard?: ReturnType<typeof setTimeout>;
    /** The saved sessions being offered for import, and where they are from. */
    importing?: { agentKey: string; folder: string; sessions: NativeSessionView[] };
    /** The restores the app stopped in (`checkpointsInterrupted`), by folder id: the rows that offer to finish or undo them. */
    interrupted: Record<string, InterruptedRestore[]>;
    listings: RegistryListing[];
    /** How many form questions wait. */
    questions: number;
    /** What each agent reported at its last start, by key. */
    reports: Record<string, CapabilityReport>;
    requests: PermissionView[];
    /** Counts registry searches: only the answer to the latest one is shown. */
    searchSerial: number;
    selected?: string;
    sessions: SessionSummary[];
    signature: string;

    /**
     * Each agent's last sign-in answer, by key, with the agent's configuration when it was asked (`agentConfig`). An answer
     * for a configuration that changed since (another command, a removed and re-added key) is not shown.
     */
    signIn: Record<string, { config: string; status: SignInStatus }>;

    /** The sign-in request running for an agent, by key: one at a time (`askSignIn`). */
    signInPending: Map<string, SignInRequest>;
    /** The folders whose latest turn was too large to copy (`checkpointsTooLarge`), by folder id. */
    tooLarge: Record<string, TooLargeFolder>;
    /** Why each rule for runs without the person would answer nothing, by the agent's key. */
    unavailableRules: Record<string, UnavailableRules>;
    view: AcpView;
} = { attempts: {}, filesLast: {}, interrupted: {}, listings: [], questions: 0, reports: {}, requests: [], searchSerial: 0, sessions: [], signature: "", signIn: {}, signInPending: new Map(), tooLarge: {}, unavailableRules: {}, view: { agents: [], consents: [], envNames: [] } };

const showError = (error: unknown): void => {
    $("acp-error").textContent = String(error instanceof Error ? error.message : error).replace(IPC_PREFIX, "");
};

const clearError = (): void => {
    $("acp-error").textContent = "";
    $("acp-notice").textContent = "";
};

const field = (id: string): string => $<HTMLInputElement | HTMLTextAreaElement>(id).value;

/** The prompt form's text box, shared by the form's submit and by the refused prompts that are put back into it. */
const promptBox = {
    read: (): string => field("acp-prompt"),
    write: (text: string): void => {
        $<HTMLTextAreaElement>("acp-prompt").value = text;
    },
};

/** Each session keeps its own draft in the one box: switching sessions never carries text from one into another (`PromptDrafts`). */
const promptDrafts = new PromptDrafts(promptBox);

/** A typed prompt that was queued and then refused is shown in the error line and put back in its own session's draft (`RefusedPrompts`). */
const refusedPrompts = new RefusedPrompts(promptDrafts, showError, () => {
    // Only the refusal notice goes: another message that has replaced it since is not this session's to take down.
    if ($("acp-error").textContent === REFUSED_PROMPT_MESSAGE) {
        $("acp-error").textContent = "";
    }
});

const guarded = async (action: () => Promise<void>): Promise<void> => {
    clearError();

    try {
        await action();
    } catch (error) {
        showError(error);
    }
};

/** Marks what sets an agent up: the first page of a narrow window leaves it out (`device.css`). */
const setup = <Part extends HTMLElement>(part: Part): Part => {
    part.classList.add("setup");

    return part;
};

const button = (label: string, ariaLabel: string, onClick: () => void): HTMLButtonElement => {
    const element = document.createElement("button");

    element.type = "button";
    element.textContent = label;
    element.setAttribute("aria-label", ariaLabel);
    element.addEventListener("click", onClick);

    return element;
};

/** What a row is about, or that with what is said of it on a line under it. */
type RowText = string | { detail: string; title: string };

const labelOf = (label: RowText): HTMLElement => {
    const text = document.createElement("span");

    if (typeof label === "string") {
        text.textContent = label;

        return text;
    }

    const title = document.createElement("strong");
    const detail = document.createElement("small");

    title.textContent = label.title;
    detail.className = "muted";
    detail.textContent = label.detail;
    text.append(title, " ", detail);

    return text;
};

const item = (label: RowText, ...actions: HTMLElement[]): HTMLLIElement => {
    const li = document.createElement("li");

    li.classList.toggle("titled", typeof label !== "string");
    li.append(labelOf(label));

    if (actions.length > 0) {
        const group = document.createElement("span");

        group.className = "row";
        group.append(...actions);
        li.append(group);
    }

    return li;
};

/** A row with a second group of controls, which sets up what the first one uses. */
const withSetup = (row: HTMLLIElement, ...actions: HTMLElement[]): HTMLLIElement => {
    const group = document.createElement("span");

    group.className = "row";
    group.append(...actions);
    row.append(setup(group));

    return row;
};

// ─── Agents and variables ───────────────────────────────────────────────────

const agentLabel = (key: string): string => state.view.agents.find((agent) => agent.key === key)?.label ?? key;

const slug = (name: string): string => {
    const base = name
        .toLowerCase()
        .split(NON_KEY)
        .filter(Boolean)
        .join("-")
        .slice(0, 30)
        .replace(TRAILING_DASH, "");
    const root = base === "" ? "agent" : base;
    let key = root;
    let n = 2;

    while (state.view.agents.some((agent) => agent.key === key)) {
        key = `${root}-${String(n)}`;
        n += 1;
    }

    return key;
};

const startIn = (key: string, folder: string) =>
    guarded(async () => {
        const id = await globalThis.neoreDevice.acpStart(key, folder);

        selectSession(id);
        openPage("session");
        await refreshSessions();
    });

const approveFolder = (key: string) =>
    guarded(async () => {
        const folder = await globalThis.neoreDevice.pickFolder();

        if (folder === null) {
            return;
        }

        const confirmed = await globalThis.neoreDevice.confirm(
            `Let “${agentLabel(key)}” work in ${folder}?\n\nIt runs as you. It is not confined to this folder, and anything it asks to do prompts you here first. You can stop approving at any time.`,
        );

        if (confirmed) {
            state.view = await savedView({ agentKey: key, folder, op: "grant" });
            renderAgents();
        }
    });

const probe = (key: string) =>
    guarded(async () => {
        const result = await globalThis.neoreDevice.acpProbe(key);

        await refreshReports();
        $("acp-notice").textContent = `${agentLabel(key)}: ${result.agentName || "agent"} ${result.agentVersion}, protocol ${String(result.protocolVersion)}. No session was opened.${result.confinement === undefined ? "" : ` ${result.confinement}`}${canImportSessions(state.reports[key]) ? " Its saved sessions can be imported." : ""}`;
    });

// ─── Signing in to the agent's own account ──────────────────────────────────

type SignInRequest = "check" | "signOut";

const SIGN_IN_TEXT: Record<SignInStatus["state"], string> = {
    signed_in: "signed in",
    signed_out: "not signed in. Sign in with the agent's own login command on this computer",
    unknown: "could not tell",
};

const signInText = (status: SignInStatus | undefined): string => {
    if (status === undefined) {
        return "not checked";
    }

    return status.detail === "" ? SIGN_IN_TEXT[status.state] : `${SIGN_IN_TEXT[status.state]}: ${status.detail}`;
};

const canSignOut = (status: SignInStatus | undefined): boolean => status?.state === "signed_in" && status.canSignOut;

/**
 * Bumped by every saved change: an agent's variable can change its value without changing its names, so a sign-in
 * answer given before a save is not trusted after it.
 */
const saves: { count: number; queue: Promise<unknown> } = { count: 0, queue: Promise.resolve() };

/** What the window asks the core to save: the same request the bridge takes. */
type SavedUpdate = Parameters<typeof globalThis.neoreDevice.acpUpdate>[0];

/** A view the window saved: the answers given before it are no longer about the configuration it left. */
const savedView = async (update: SavedUpdate): Promise<AcpView> => {
    // Saves go one at a time, in the order they were made: an older answer cannot land after a newer one.
    const previous = saves.queue;
    let finish: () => void = () => {};

    saves.queue = new Promise<void>((resolve) => {
        finish = () => {
            resolve();
        };
    });

    await previous;

    try {
        const view = await globalThis.neoreDevice.acpUpdate(update);

        saves.count += 1;

        return view;
    } finally {
        finish();
    }
};

/** The account line of an agent's row: a polite live region, so a sign-in answer or request is announced to screen readers. */
const accountItem = (key: string, ...actions: HTMLElement[]): HTMLLIElement => {
    const row = item(`Account: ${accountText(key)}`, ...actions);

    row.firstElementChild?.setAttribute("role", "status");

    return row;
};

/** What decides which account an agent reaches: its program, its variables, and every change saved since. */
const agentConfig = (key: string): string => {
    const agent = state.view.agents.find((candidate) => candidate.key === key);

    return JSON.stringify([saves.count, agent?.command, agent?.args, agent?.install, agent?.envNames, state.view.envNames]);
};

const accountText = (key: string): string => {
    const pending = state.signInPending.get(key);
    const attempt = state.attempts[key];

    if (pending === undefined && attempt !== undefined && attempt.state !== "signed_in") {
        return attemptText(attempt);
    }

    return pending === undefined ? signInText(signInOf(key)) : SIGN_IN_PENDING[pending];
};

/** What the account line says of a sign-in that runs or has ended without success. */
const attemptText = (attempt: SignInAttempt): string => {
    switch (attempt.state) {
        case "cancelled": {
            return "sign-in cancelled";
        }

        case "failed": {
            return attempt.error === undefined || attempt.error === "" ? "sign-in failed" : `sign-in failed: ${attempt.error}`;
        }

        case "starting": {
            return "starting the sign-in…";
        }

        default: {
            return attempt.terminal === true
                ? "waiting for you to finish the agent's login in the terminal window that opened. Neore does not see what you type there"
                : "waiting for you to finish signing in in your browser";
        }
    }
};

const attemptRunning = (key: string): boolean => {
    const attempt = state.attempts[key];

    return attempt?.state === "starting" || attempt?.state === "waiting";
};

/** The row for a waiting sign-in: the host first, then the whole address as plain text, the agent's own words, and the actions. Nothing opens by itself. */
const linkRows = (key: string): HTMLLIElement[] => {
    const attempt = state.attempts[key];
    const link = attempt?.link;

    if (attempt === undefined || link === undefined) {
        return [];
    }

    const row = document.createElement("li");
    const text = document.createElement("span");
    const host = document.createElement("strong");
    const address = document.createElement("code");

    host.textContent = link.host;
    // The whole address as text only: never an anchor, so only the button below can open it.
    address.textContent = link.url;
    address.className = "sign-in-link";
    text.setAttribute("role", "status");
    text.append("Finish signing in on ", host, ": ", address, attempt.message === undefined || attempt.message === "" ? "" : ` ${attempt.message}`);

    const actions = document.createElement("span");

    actions.className = "row";
    actions.append(
        button("Open in browser", `Open the sign-in page of ${agentLabel(key)} in your browser`, () => {
            guarded(async () => {
                await globalThis.neoreDevice.acpSignInOpen(key);
            });
        }),
        button("Copy link", `Copy the sign-in link of ${agentLabel(key)}`, () => {
            guarded(async () => {
                // eslint-disable-next-line n/no-unsupported-features/node-builtins -- the window is a browser page
                await navigator.clipboard.writeText(link.url);
                $("acp-notice").textContent = "Link copied.";
            });
        }),
    );
    row.append(text, actions);

    return [row];
};

const startSignIn = (key: string, methodId: string) =>
    guarded(async () => {
        if (signInBusy(key)) {
            return;
        }

        const attempt = await globalThis.neoreDevice.acpSignInStart(key, methodId);

        state.attempts[key] = attempt;
        renderKeepingFocus(key);
    });

const cancelSignIn = (key: string) =>
    guarded(async () => {
        await globalThis.neoreDevice.acpSignInCancel(key);
        await refreshAttempts();
    });

/**
 * Reads main's sign-ins again. One that ended signed in hands its check to the row: no second check is made.
 */
const refreshAttempts = async (): Promise<void> => {
    const list = await globalThis.neoreDevice.acpSignInAttempts();
    const next = Object.fromEntries(list.map((attempt) => [attempt.agentKey, attempt]));

    if (JSON.stringify(next) === JSON.stringify(state.attempts)) {
        return;
    }

    for (const attempt of list) {
        if (attempt.state === "signed_in" && attempt.status !== undefined) {
            state.signIn[attempt.agentKey] = { config: agentConfig(attempt.agentKey), status: attempt.status };
        }
    }

    state.attempts = next;
    renderKeepingFocus(undefined);
};

/** Rebuilds the agent rows, and puts focus back on the control that had it: a button that went away hands it to the agent's own check. */
const renderKeepingFocus = (key: string | undefined): void => {
    const focused = focusedAgentControl();

    renderAgents();
    restoreAgentFocus(focused, key);
};

/** The agent's last sign-in answer, if it was given for the agent as it is configured now. */
const signInOf = (key: string): SignInStatus | undefined => {
    const known = state.signIn[key];

    return known?.config === agentConfig(key) ? known.status : undefined;
};

/** How the row names a request that is running. */
const SIGN_IN_PENDING: Record<SignInRequest, string> = {
    check: "checking…",
    signOut: "signing out…",
};

/**
 * Asks the main process about an agent's account, one request per agent at a time: a second would start another agent
 * process, and a check answered from before a sign-out could replace its result. The row says what runs meanwhile.
 */
const askSignIn = async (key: string, request: SignInRequest, ask: () => Promise<SignInStatus>): Promise<void> => {
    const config = agentConfig(key);
    // The rows are rebuilt while the request runs; the control the person used gets its focus back after each rebuild.
    const focused = focusedAgentControl();

    state.signInPending.set(key, request);
    renderAgents();
    restoreAgentFocus(focused, key);

    try {
        state.signIn[key] = { config, status: await ask() };
    } finally {
        // Read again: the person can have moved on to another field while the request ran.
        const stillFocused = focusedAgentControl();

        state.signInPending.delete(key);
        renderAgents();
        restoreAgentFocus(stillFocused, key);
    }
};

/** The label of the agent-list control that has focus, if one does: rebuilding the rows would drop it. */
const focusedAgentControl = (): string | undefined => {
    const active = document.activeElement;

    return active instanceof HTMLButtonElement && $("acp-agents").contains(active) ? (active.getAttribute("aria-label") ?? undefined) : undefined;
};

/**
 * Puts focus back on the control with `label` after the rows are rebuilt. A control that is hidden meanwhile (Sign out,
 * during a request) falls back to the agent's own check, so keyboard focus never drops to the page.
 */
const restoreAgentFocus = (label: string | undefined, key: string | undefined): void => {
    if (label === undefined) {
        return;
    }

    const controls = [...$("acp-agents").querySelectorAll("button")];
    const target = controls.find((control) => control.getAttribute("aria-label") === label)
        ?? (key === undefined ? undefined : controls.find((control) => control.getAttribute("aria-label") === `Check whether ${agentLabel(key)} is signed in`));

    target?.focus();
};

/** What the account line offers to sign in: one button per method the agent offered, only for an agent that is not signed in, or Cancel while a sign-in runs. */
const signInButtons = (key: string, label: string): HTMLElement[] => {
    if (attemptRunning(key)) {
        return [button("Cancel sign-in", `Cancel signing ${label} in`, () => cancelSignIn(key))];
    }

    const status = signInOf(key);

    if (status === undefined || status.state === "signed_in" || state.signInPending.has(key)) {
        return [];
    }

    return status.methods.map((method) => button(`Sign in: ${method.name}`, `Sign ${label} in with ${method.name}`, () => startSignIn(key, method.id)));
};

/** A sign-in request for `key` is running; its row says which, so a click meanwhile does nothing. */
const signInBusy = (key: string): boolean => state.signInPending.has(key) || attemptRunning(key);

const checkSignIn = (key: string) =>
    guarded(async () => {
        if (signInBusy(key)) {
            return;
        }

        await askSignIn(key, "check", () => globalThis.neoreDevice.acpSignInStatus(key));
        delete state.attempts[key];
    });

const signOut = (key: string) =>
    guarded(async () => {
        if (signInBusy(key)) {
            return;
        }

        const open = state.sessions.filter((session) => session.agentKey === key && session.status !== "ended").length;
        const sessions = open === 1 ? "session" : "sessions";
        const ending = open === 0 ? "" : ` Its ${String(open)} open ${sessions} on this computer end first.`;

        if (!await globalThis.neoreDevice.confirm(`Sign ${agentLabel(key)} out of its account?${ending}`)) {
            return;
        }

        // Checked again: a request could have started while this one's dialog was open.
        if (!signInBusy(key)) {
            await askSignIn(key, "signOut", () => globalThis.neoreDevice.acpSignOut(key));
            delete state.attempts[key];
        }
    });

// ─── Importing saved sessions ───────────────────────────────────────────────

const refreshReports = async (): Promise<void> => {
    state.reports = await globalThis.neoreDevice.acpReports();

    const reasons = state.view.agents.map(async ({ key }) => [key, await globalThis.neoreDevice.unattendedRules(key)] as const);

    state.unavailableRules = Object.fromEntries(await Promise.all(reasons));

    // An agent that was changed reports nothing until it starts again: its open list goes with the control.
    if (state.importing !== undefined && !canImportSessions(state.reports[state.importing.agentKey])) {
        state.importing = undefined;
        renderImport();
    }

    renderAgents();
};

const importedText = (summary: ImportSummary): string => {
    if (summary.status === "already") {
        return "That session is already in Neore; nothing was added.";
    }

    const notes = [
        summary.droppedTurns > 0 ? `${String(summary.droppedTurns)} later turns were not kept` : "",
        summary.shortenedTurns > 0 ? `${String(summary.shortenedTurns)} turns have a message cut to the size Neore stores` : "",
    ].filter(Boolean);

    return `Imported ${String(summary.turns)} turns as a thread in Neore.${notes.length === 0 ? "" : ` ${notes.join("; ")}.`}`;
};

const renderImport = (): void => {
    const { importing } = state;

    $("acp-import").hidden = importing === undefined;

    if (importing === undefined) {
        return;
    }

    const { agentKey, folder, sessions } = importing;

    $("acp-import-heading").textContent = `Saved sessions of ${agentLabel(agentKey)} in ${folder}`;
    $("acp-import-list").replaceChildren(
        ...sessions.length === 0
            ? [item("None.")]
            : sessions.map((session) => {
                const when = session.updatedAt === "" ? "" : ` · ${new Date(session.updatedAt).toLocaleString()}`;
                const name = session.title === "" ? "Untitled session" : session.title;

                return item(
                    `${name}${when}`,
                    button("Import", `Import the session ${name}`, () => {
                        guarded(async () => {
                            $("acp-notice").textContent = "Importing…";
                            $("acp-notice").textContent = importedText(await globalThis.neoreDevice.acpImport(agentKey, folder, session.sessionId, session.title === "" ? undefined : session.title));
                        });
                    }),
                );
            }),
    );
};

const openImport = (agentKey: string, folder: string) =>
    guarded(async () => {
        $("acp-notice").textContent = "Asking the agent for its saved sessions…";
        state.importing = { agentKey, folder, sessions: await globalThis.neoreDevice.acpImportList(agentKey, folder) };
        $("acp-notice").textContent = "";
        renderImport();
    });

/** What the person is asked before the worktrees switch goes on: it says what an agent in a worktree can reach beyond the folder. */
const worktreesConfirmation = (folderLabel: string): string =>
    `Let coding agents work in separate git worktrees of “${folderLabel}”? Each thread gets its own copy of the repository on its own branch, in a folder beside it named “${folderLabel}.neore-worktrees”. `
    + "An agent working there can change the repository's branches and history, but not its hooks or settings. Turn it off again at any time.";

/** Turns one of a folder's switches on, after a question, or off. */
const setFolderFeature = (feature: "checkpoints" | "files" | "worktrees", folderId: string, confirmation: string, on: boolean): void => {
    guarded(async () => {
        try {
            if (!on) {
                await globalThis.neoreDevice.settingsUpdate({ folderFeatures: { [feature]: false, folderId } });

                return;
            }

            await confirmThenUpdate(globalThis.neoreDevice, confirmation, { folderFeatures: { [feature]: true, folderId } });
        } finally {
            // Drawn from the core's answer, whether the change was made, declined or refused: the box shows what is set.
            state.view = await globalThis.neoreDevice.acpView();
            state.filesLast = await globalThis.neoreDevice.hostFilesLast();
            renderAgents();
        }
    });
};

/** Lets the agent be started in that folder while the person is away, or ends that. */
const setUnattended = (consent: AcpConsent, on: boolean): void => {
    guarded(async () => {
        try {
            await switchUnattended(globalThis.neoreDevice, { ...consent, agentLabel: agentLabel(consent.agentKey) }, on);
        } finally {
            state.view = await globalThis.neoreDevice.acpView();
            renderAgents();
        }
    });
};

/** A row under that switch: one of its rules, or what waits all the same. */
const ruleRow = (row: HTMLLIElement): HTMLElement => {
    row.classList.add("rule");

    return setup(row);
};

/** The switch for webhooks, under the first one and its rules. */
const othersItem = (consent: AcpConsent): HTMLElement => {
    const box = document.createElement("input");
    const label = document.createElement("label");
    const row = item("No rule answers in such a run.");

    box.type = "checkbox";
    box.checked = consent.startsFromOthers !== undefined;
    box.setAttribute("aria-describedby", "acp-others-help");
    box.addEventListener("change", () => {
        guarded(async () => {
            try {
                await switchOthers(globalThis.neoreDevice, { ...consent, agentLabel: agentLabel(consent.agentKey) }, box.checked);
            } finally {
                state.view = await globalThis.neoreDevice.acpView();
                renderAgents();
            }
        });
    });
    label.append(box, ` ${OTHERS_SWITCH}`);
    label.setAttribute("aria-label", `${OTHERS_SWITCH}: ${agentLabel(consent.agentKey)} in ${consent.folderPath}`);
    row.prepend(label);

    return ruleRow(row);
};

/** What the rules of an agent are told by. How Neore's own asks is known before it starts. */
const agentFacts = (agentKey: string) => {
    return { agentLabel: agentLabel(agentKey), isKnown: state.reports[agentKey] !== undefined || state.view.agents.some(({ firstParty, key }) => firstParty && key === agentKey), unavailable: state.unavailableRules[agentKey] };
};

/** Draws why some things always wait, for the agents that may be started without the person. */
const renderWhyThingsWait = (): void => {
    const started = new Set(state.view.consents.filter(({ startsUnattended }) => startsUnattended !== undefined).map(({ agentKey }) => agentKey));
    const reasons = whyThingsWait([...started].map((agentKey) => agentFacts(agentKey)));
    const list = $("acp-unattended-why");

    list.hidden = reasons.length === 0;
    list.replaceChildren(...reasons.map((reason) => item(reason)));
};

/** The rules below that switch, and a line on what waits all the same. */
const ruleItems = (consent: AcpConsent): HTMLElement[] => {
    const hasWorktrees = state.view.folderFeatures?.[consent.folderId]?.worktrees === true;

    const { rows, waits } = rulesShown(consent, { hasWorktrees, ...agentFacts(consent.agentKey) });
    const items = rows.map(({ isOn, label, reason, rule }) => {
        const box = document.createElement("input");
        const text = document.createElement("label");

        box.type = "checkbox";
        box.checked = isOn;
        box.disabled = reason !== undefined && !isOn;
        box.addEventListener("change", () => {
            guarded(async () => {
                try {
                    await switchRule(globalThis.neoreDevice, { ...consent, agentLabel: agentLabel(consent.agentKey) }, rule, box.checked);
                } finally {
                    state.view = await globalThis.neoreDevice.acpView();
                    renderAgents();
                }
            });
        });
        text.append(box, ` ${label}`);
        text.setAttribute("aria-label", `${label}: ${agentLabel(consent.agentKey)} in ${consent.folderPath}`);

        const row = item(reason ?? "");

        row.prepend(text);

        return ruleRow(row);
    });

    const waiting = waits === undefined ? [] : [ruleRow(item(waits))];

    return consent.startsUnattended === undefined ? [] : [...items, ...waiting, othersItem(consent)];
};

/** The switch "May be started without me" beside one approved folder of an agent. */
const unattendedSwitch = (consent: AcpConsent): HTMLElement => {
    const box = document.createElement("input");
    const label = document.createElement("label");

    box.type = "checkbox";
    box.checked = consent.startsUnattended !== undefined;
    box.setAttribute("aria-describedby", "acp-unattended-help");
    box.addEventListener("change", () => setUnattended(consent, box.checked));
    label.append(box, " May be started without me");
    label.setAttribute("aria-label", `${agentLabel(consent.agentKey)} may be started without me in ${consent.folderPath}`);

    return label;
};

/** Fetches the branch of new worktrees first, or not. No question: the fetch is on for every folder until it is turned off here. */
const setFetchFirst = (folderId: string, on: boolean): void => {
    guarded(async () => {
        try {
            const { pairingEpoch } = await globalThis.neoreDevice.settingsGet();

            await globalThis.neoreDevice.settingsUpdate({ ...(on && { expectPairingEpoch: pairingEpoch }), folderFeatures: { folderId, startFromLocal: !on } });
        } finally {
            state.view = await globalThis.neoreDevice.acpView();
            renderAgents();
        }
    });
};

/** Trusts what a project tells coding agents to run by itself, also what is new of it since, or takes it back. The question is the main process's own, not this page's. */
const trustProject = (folderId: string, trusted: boolean): void => {
    guarded(async () => {
        try {
            await globalThis.neoreDevice.acpTrustProject(folderId, trusted);
        } finally {
            state.view = await globalThis.neoreDevice.acpView();
            renderAgents();
        }
    });
};

/** What the person is asked before the files view goes on: it says who can look, and that nothing leaves the computer. */
const filesConfirmation = (folderLabel: string): string =>
    `Let the Neore app on this computer show the files of “${folderLabel}” to you while a coding thread works there? You can browse the folder and open a file, read-only. `
    + "The files stay on this computer and are never sent to Neore's servers. Files that look like keys or passwords are listed but never opened. "
    + "The first time in each run of the app you are asked once more; if you decline then, it stays off until you restart Neore. Turn it off again at any time.";

/** Deletes the saved record of the selected session after the person confirms. The window names the app's session; the main process finds the record. */
const deleteSavedRecord = (): void => {
    guarded(async () => {
        if (!await globalThis.neoreDevice.confirm("Delete the saved record of this session? The conversation can no longer be picked up again from it. A session that is still running keeps going but is no longer saved.")) {
            return;
        }

        $("acp-notice").textContent = deletedNote(await globalThis.neoreDevice.savedSessionForget(selectedId()), false);
    });
};

/** Deletes every saved session of Neore's own agent on this computer, including those of threads the window no longer lists. */
const deleteAllSavedSessions = (): void => {
    guarded(async () => {
        if (!await globalThis.neoreDevice.confirm("Delete EVERY saved session of Neore's own agent on this computer, also those opened by another copy of Neore or another profile of this account? Conversations can no longer be picked up again from them. A server's saved sessions are deleted from its own row.")) {
            return;
        }

        $("acp-notice").textContent = deletedNote(await globalThis.neoreDevice.savedSessionsForget(), true);
    });
};

/** Deletes a folder's copies after the person confirms. The folder's own files are never touched. */
const deleteCheckpoints = (folder: Pick<AcpConsent, "folderId" | "folderLabel">): void => {
    guarded(async () => {
        if (!await globalThis.neoreDevice.confirm(`Delete the copies kept for “${folder.folderLabel}”? The folder itself is not changed. Turns can no longer be rolled back to those copies.`)) {
            return;
        }

        const removed = await globalThis.neoreDevice.checkpointsDelete(folder.folderId);

        $("acp-notice").textContent = removed === 0 ? "There were no copies to delete." : "Deleted.";
    });
};

/**
 * Reads the restores the app stopped in, and draws the folders again when they changed. Not through `guarded`: it must not clear a message the person
 * has not read. Overlapping reads (a change event while the person's own finish refreshes) keep the newest answer only.
 */
const refreshInterrupted = newestOnly(
    async () => await globalThis.neoreDevice.checkpointsInterrupted(),
    (found) => {
        if (JSON.stringify(found) === JSON.stringify(state.interrupted)) {
            return;
        }

        state.interrupted = found;
        renderFolders();
    },
);

/** Reads which folders' latest turn was too large to copy, and draws the folders again when that changed. Same rules as {@link refreshInterrupted}. */
const refreshTooLarge = newestOnly(
    async () => await globalThis.neoreDevice.checkpointsTooLarge(),
    (found) => {
        if (JSON.stringify(found) === JSON.stringify(state.tooLarge)) {
            return;
        }

        state.tooLarge = found;
        renderFolders();
    },
);

/**
 * Finishes or undoes a restore the app stopped in. The main process asks the person (a native question, Cancel by default) and answers with one
 * fixed sentence, shown as it is; a refusal leaves the row as it was.
 */
const resumeRestore = (folder: Pick<AcpConsent, "folderId">, restoreId: string, action: ResumeAction, worktreeId: string | undefined): void => {
    guarded(async () => {
        const outcome = await globalThis.neoreDevice.checkpointsResume({ action, folderId: folder.folderId, restoreId, ...(worktreeId !== undefined && { worktreeId }) });

        $("acp-notice").textContent = outcome.message;
        await refreshInterrupted();
    });
};

/** The note after the files switch, such as "Last viewed from the app: 14:32", or nothing when the page has not looked at the folder in this run. */
const lastViewed = (folderId: string): string => {
    const at = state.filesLast[folderId];

    return at === undefined ? "" : ` Last viewed from the app: ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
};

const removeWorktree = (worktree: Pick<AcpWorktree, "branch" | "folderId" | "id">): void => {
    guarded(async () => {
        if (!await globalThis.neoreDevice.confirm(`Remove the worktree on branch ${worktree.branch}? Its folder is deleted when it holds no unsaved work. The branch stays.`)) {
            return;
        }

        const outcome = await globalThis.neoreDevice.acpWorktreeRemove(worktree.folderId, worktree.id);

        $("acp-notice").textContent = "message" in outcome ? outcome.message : "Removed.";
        state.view = await globalThis.neoreDevice.acpView();
        renderAgents();
        await refreshCleanup();
    });
};

/** One row per approved folder (agents share it): its switches, and the worktrees made for it. */
const renderFolders = (): void => {
    const { view } = state;
    // Agents share a folder: it is listed once.
    const byFolder = new Map(view.consents.map((consent) => [consent.folderId, consent]));
    const folders = view.consents.filter((consent) => byFolder.get(consent.folderId) === consent);

    $("acp-folders").replaceChildren(
        ...folders.length === 0
            ? [item("No folders approved yet.")]
            : folders.flatMap((folder) => {
                const box = document.createElement("input");
                const label = document.createElement("label");
                const on = view.folderFeatures?.[folder.folderId]?.worktrees === true;

                box.type = "checkbox";
                box.checked = on;
                box.addEventListener("change", () => setFolderFeature("worktrees", folder.folderId, worktreesConfirmation(folder.folderLabel), box.checked));
                label.append(box, " Worktrees");
                label.setAttribute("aria-label", `Worktrees for ${folder.folderPath}`);

                const fetchBox = document.createElement("input");
                const fetchLabel = document.createElement("label");

                fetchBox.type = "checkbox";
                fetchBox.checked = view.startFromLocal?.includes(folder.folderId) !== true;
                fetchBox.addEventListener("change", () => setFetchFirst(folder.folderId, fetchBox.checked));
                fetchLabel.append(fetchBox, " Fetch before a new worktree");
                fetchLabel.title = "A new worktree starts from the newest commit of its branch on the remote named origin. Nothing asks you to sign in: when the fetch does not work, it starts from the commit this computer has, and the chat says so.";
                fetchLabel.setAttribute("aria-label", `Fetch before a new worktree of ${folder.folderPath}`);

                const filesBox = document.createElement("input");
                const filesLabel = document.createElement("label");
                const filesOn = view.folderFeatures?.[folder.folderId]?.files === true;

                filesBox.type = "checkbox";
                filesBox.checked = filesOn;
                filesBox.addEventListener("change", () => setFolderFeature("files", folder.folderId, filesConfirmation(folder.folderLabel), filesBox.checked));
                filesLabel.append(filesBox, ` Files view${filesOn ? lastViewed(folder.folderId) : ""}`);
                filesLabel.setAttribute("aria-label", `Files view for ${folder.folderPath}${filesOn ? lastViewed(folder.folderId) : ""}`);

                const checkpointsBox = document.createElement("input");
                const checkpointsLabel = document.createElement("label");

                // eslint-disable-next-line n/no-unsupported-features/node-builtins -- this is a page in a window, not Node: it has `navigator`
                const available = checkpointsAvailable(navigator.userAgent);

                checkpointsBox.type = "checkbox";
                checkpointsBox.checked = available && view.folderFeatures?.[folder.folderId]?.checkpoints === true;
                checkpointsBox.disabled = !available;

                const switchWord = checkpointsBox.checked ? "on" : "off";

                checkpointsBox.addEventListener("change", () => setFolderFeature("checkpoints", folder.folderId, checkpointsConfirmation(folder.folderLabel, available), checkpointsBox.checked));
                checkpointsLabel.append(checkpointsBox, checkpointsText(checkpointsBox.checked, available));
                checkpointsLabel.setAttribute("aria-label", `Checkpoints for ${folder.folderPath}, ${available ? switchWord : "not available on Windows"}`);

                const trustBox = document.createElement("input");
                const trustLabel = document.createElement("label");

                trustBox.type = "checkbox";
                trustBox.checked = view.folderFeatures?.[folder.folderId]?.agentSettings === true;
                trustBox.addEventListener("change", () => trustProject(folder.folderId, trustBox.checked));
                trustLabel.append(trustBox, " Trust its agent settings");
                trustLabel.title = "Hooks, MCP servers, helper commands and plugins this project tells coding agents to run. An agent does not start in a project that has any until you trust it. After a change to them, a message you did not type, such as one from an API key, is refused until you choose Look again.";
                trustLabel.setAttribute("aria-label", `Trust the agent settings of ${folder.folderPath}`);

                const row = item(folder.folderPath);

                row.append(
                    trustLabel,
                    ...trustBox.checked
                        ? [button("Look again", `Look at what is new or changed in the agent settings of ${folder.folderPath}`, () => trustProject(folder.folderId, true))]
                        : [],
                    label,
                    ...on ? [fetchLabel] : [],
                    filesLabel,
                    checkpointsLabel,
                    button("Setup script", `Show the setup script of ${folder.folderPath}`, () => openSetupPanel(folder, guarded)),
                    button("Delete checkpoints", `Delete the checkpoints kept for ${folder.folderPath}`, () => deleteCheckpoints(folder)),
                );

                const stopped = restoreRows(state.interrupted[folder.folderId], (worktreeId) => (view.worktrees ?? []).find((worktree) => worktree.id === worktreeId)?.branch).map((stoppedRow) =>
                    item(
                        stoppedRow.label,
                        ...stoppedRow.actions.map((offered) =>
                            button(offered.text, offered.ariaLabel, () => resumeRestore(folder, stoppedRow.restoreId, offered.action, stoppedRow.worktreeId)),
                        ),
                    ),
                );

                const tooLarge = state.tooLarge[folder.folderId];

                return [
                    row,
                    ...tooLarge === undefined ? [] : [item(tooLargeNotice(tooLarge.directory))],
                    ...stopped,
                    ...(view.worktrees ?? [])
                        .filter((worktree) => worktree.folderId === folder.folderId)
                        .map((worktree) =>
                            item(
                                `↳ ${worktree.branch}${on ? "" : " (switch is off)"}`,
                                button("Open", `Show the worktree on ${worktree.branch}`, () => {
                                    guarded(async () => {
                                        await globalThis.neoreDevice.acpWorktreeOpen(worktree.folderId, worktree.id);
                                    });
                                }),
                                button("Remove", `Remove the worktree on ${worktree.branch}`, () => removeWorktree(worktree)),
                            ),
                        ),
                ];
            }),
    );
};

/** The rows the card shows now, so a refresh that changes nothing can be told from one that does. */
const cleanupShown: { signature: string | undefined } = { signature: undefined };

/** The worktrees the cleanup held back, as of the last read: the main process decides, this only shows them. */
const renderCleanup = (view: CleanupWindow): void => {
    const rows = cleanupRows(view);
    const act = (action: CardAction, row: { branch: string; folderId: string; id: string }): void => {
        const { folderId, id } = row;

        guarded(async () => {
            switch (action) {
            case "commit": {
                // The main process asks in a native dialog of its own wording.
                const outcome = await globalThis.neoreDevice.acpWorktreeCommitRemove(folderId, id);

                $("acp-notice").textContent = "message" in outcome ? outcome.message : "Committed to the branch and removed.";

            break;
            }
            case "keep": {
                await globalThis.neoreDevice.acpWorktreeKeep(folderId, id);

            break;
            }
            case "open": {
                await globalThis.neoreDevice.acpWorktreeOpen(folderId, id);

            break;
            }
            case "remove": {
                // The same confirmed removal as the folder list's Remove, which refreshes this card itself.
                removeWorktree(row);

                return;
            }
            default: {
                break;
            }
            }

            state.view = await globalThis.neoreDevice.acpView();
            renderAgents();
            await refreshCleanup();
        });
    };

    $("acp-cleanup-dev").hidden = !view.dev;

    // A background refresh (another agent streaming output) that finds the same rows leaves the buttons alone: a rebuilt list would drop the keyboard focus.
    const signature = cleanupSignature(rows);

    if (signature === cleanupShown.signature) {
        return;
    }

    cleanupShown.signature = signature;

    const list = $("acp-cleanup");
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement) ? document.activeElement.dataset.cleanupAction : undefined;

    list.replaceChildren(
        ...rows.length === 0
            ? [item(CLEANUP_EMPTY)]
            : rows.map((row) =>
                item(
                    row.label,
                    ...row.actions.map((entry) => {
                        const element = button(entry.text, entry.ariaLabel, () => act(entry.action, row));

                        element.dataset.cleanupAction = cleanupActionKey(row, entry.action);

                        return element;
                    }),
                ),
            ),
    );

    if (focused !== undefined) {
        // The same action on the same worktree if it is still listed, else the first control that is left.
        const same = [...list.querySelectorAll<HTMLElement>("button")].find((candidate) => candidate.dataset.cleanupAction === focused);

        (same ?? list.querySelector<HTMLElement>("button"))?.focus();
    }
};

const refreshCleanup = async (): Promise<void> => {
    renderCleanup(await globalThis.neoreDevice.acpWorktreeCleanup());
};

/** The list of pages says that an agent waits for an answer, or how many run. */
const noteAgents = (): void => {
    const waiting = state.requests.length + state.questions;
    const running = state.sessions.filter(({ status }) => status !== "ended").length;

    if (waiting > 0) {
        setPageNote("agents", waiting === 1 ? "1 question for you" : `${String(waiting)} questions for you`, true);
    } else {
        setPageNote("agents", running === 0 ? "None running" : `${String(running)} running`);
    }
};

/** The account line of an agent. One with a sign-in that waits for the person shows on the first page too. */
const accountRow = (key: string, ...actions: HTMLElement[]): HTMLElement => {
    const row = accountItem(key, ...actions);

    return state.attempts[key] === undefined ? setup(row) : row;
};

const renderAgents = (): void => {
    const { view } = state;

    renderFolders();

    $("acp-agents").replaceChildren(
        ...view.agents.length === 0
            ? [item("No agents yet.")]
            : view.agents.flatMap((agent) => [
                withSetup(
                    item({
                        detail: agent.install === null ? [agent.command, ...agent.args].join(" ") : `${agent.install.version} from the registry, by ${agent.install.publisher} (pinned, checksum ${agent.install.sha256.slice(0, 12)}…)`,
                        title: agent.label,
                    }),
                    button("Check version", `Check the version of ${agent.label}`, () => probe(agent.key)),
                    button("Check sign-in", `Check whether ${agent.label} is signed in`, () => checkSignIn(agent.key)),
                    button("Approve a folder…", `Approve a folder for ${agent.label}`, () => approveFolder(agent.key)),
                    button("Remove", `Remove ${agent.label}`, () => {
                        guarded(async () => {
                            if (!await globalThis.neoreDevice.confirm(`Remove “${agent.label}”, its variables${agent.install === null ? "" : " and its installed files"}?`)) {
                                return;
                            }

                            state.view = await savedView({ key: agent.key, op: "removeAgent" });
                            renderAgents();
                        });
                    }),
                ),
                accountRow(
                    agent.key,
                    ...!state.signInPending.has(agent.key) && canSignOut(signInOf(agent.key)) ? [button("Sign out", `Sign ${agent.label} out of its account`, () => signOut(agent.key))] : [],
                    ...signInButtons(agent.key, agent.label),
                ),
                ...linkRows(agent.key),
                ...view.consents
                    .filter((consent) => consent.agentKey === agent.key)
                    .flatMap((consent) => [
                        withSetup(
                            item(
                                consent.folderPath,
                                button("Start", `Start ${agent.label} in ${consent.folderPath}`, () => startIn(agent.key, consent.folderPath)),
                            ),
                            unattendedSwitch(consent),
                            // Only for an agent that said it can; a missing, unknown or not-offered answer shows nothing.
                            ...canImportSessions(state.reports[agent.key])
                                ? [button("Import sessions…", `Import saved sessions of ${agent.label} in ${consent.folderPath}`, () => openImport(agent.key, consent.folderPath))]
                                : [],
                            button("Stop approving", `Stop approving ${agent.label} in ${consent.folderPath}`, () => {
                                guarded(async () => {
                                    state.view = await savedView({ agentKey: agent.key, folderId: consent.folderId, op: "revoke" });
                                    renderAgents();
                                });
                            }),
                        ),
                        ...ruleItems(consent),
                    ]),
            ]),
    );

    renderWhyThingsWait();

    const scope = $<HTMLSelectElement>("acp-env-scope");
    const chosen = scope.value;

    scope.replaceChildren(
        new Option("All agents", ""),
        ...view.agents.map((agent) => new Option(agent.label, agent.key)),
    );
    scope.value = chosen;

    const variables = [
        ...view.envNames.map((name) => { return { agentKey: undefined as string | undefined, name }; }),
        ...view.agents.flatMap((agent) => agent.envNames.map((name) => { return { agentKey: agent.key, name }; })),
    ];

    $("acp-env").replaceChildren(
        ...variables.length === 0
            ? [item("None.")]
            : variables.map(({ agentKey, name }) => {
                const owner = agentKey === undefined ? "All agents" : agentLabel(agentKey);

                return item(
                    `${owner}: ${name} = ••••••••`,
                    button("Remove", `Remove ${name} for ${owner}`, () => {
                        guarded(async () => {
                            state.view = await savedView({ agentKey, name, op: "removeEnv" });
                            renderAgents();
                        });
                    }),
                );
            }),
    );
};

// ─── Registry ───────────────────────────────────────────────────────────────

const installFromRegistry = (listing: RegistryListing) =>
    guarded(async () => {
        // The main process words and shows the confirmation (publisher, version, source); this only asks.
        const view = await globalThis.neoreDevice.acpRegistryInstall(listing.id, listing.version);

        if (view === null) {
            return;
        }

        state.view = view;
        renderAgents();
        renderRegistry(state.listings);
        $("acp-notice").textContent = `${listing.name} ${listing.version} is installed. Approve a folder for it to use it.`;
    });

const renderRegistry = (listings: RegistryListing[]): void => {
    state.listings = listings;

    $("acp-registry-results").replaceChildren(
        ...listings.length === 0
            ? [item("No agents found.")]
            : listings.map((listing) => {
                const installed = state.view.agents.find((agent) => agent.key === listing.id)?.install;
                const li = item(
                    `${listing.name} ${listing.version} · by ${listing.publisher} · ${listing.license}`,
                    ...listing.installable
                        ? [button(installed === null || installed === undefined ? "Install…" : "Reinstall…", `Install ${listing.name} ${listing.version}`, () => installFromRegistry(listing))]
                        : [],
                );
                const note = document.createElement("small");

                note.className = "muted";
                note.textContent = listing.installable ? listing.description : `Not installable here: ${listing.reason ?? "unknown"}`;
                li.append(note);

                return li;
            }),
    );
};

// ─── Requests waiting for the user ──────────────────────────────────────────

const answerRequests = (action: () => Promise<unknown>) =>
    guarded(async () => {
        try {
            await action();
        } finally {
            // A request that timed out or was answered elsewhere fails here, and the bar must still drop it.
            try {
                await refreshRequests();
            } catch {
                // The answer's own error is the one to show.
            }
        }
    });

/** The agent's plan as it was written: Markdown is not drawn, so nothing in it can hide. A hidden character in it is spelled out. */
const planBlock = (text: string, allows: ReadonlyArray<HTMLElement>): HTMLElement => {
    const block = document.createElement("section");
    const title = document.createElement("h3");
    const plan = document.createElement("pre");

    title.textContent = "Proposed plan";
    fillUnseen(plan, { kind: REQUEST_KINDS.plan, text });
    block.append(title, plan, scrollBox(plan, "Proposed plan", allows).note);

    return block;
};

/** The card's own warning: its `id` is what the Allow buttons point at as their description. */
const unseenWarning = (request: PermissionView): HTMLElement => {
    const warning = document.createElement("div");

    warning.className = "warning";
    warning.id = `unseen-${String(request.id)}`;
    warning.setAttribute("role", "alert");
    warning.textContent = UNSEEN_WARNING;

    return warning;
};

/** The command is shown without a click, and so is the details of a request to leave the plan mode that brought no plan. */
const isOpenByDefault = (request: PermissionView): boolean => request.command !== null || (request.toolKind === "switch_mode" && request.plan === null);

/** `allowsWithOthers`: the button that allows this request together with others, if one does. */
const requestLine = (request: PermissionView, allowsWithOthers: ReadonlyArray<HTMLElement>): HTMLElement => {
    const box = document.createElement("div");
    const line = document.createElement("div");
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    const full = document.createElement("pre");
    const actions = document.createElement("div");

    box.className = "request";
    line.className = "line";
    summary.textContent = request.command === null ? "Full details" : "Full command and details";
    // Everything the agent wrote is shown with its hidden characters spelled out in place, and the card says once that there are some.
    fillUnseen(line, { kind: "command", text: [request.tool, request.target, request.folder].filter(Boolean).join(" · ") });
    fillUnseen(full, ...(request.command === null ? [] : [{ kind: REQUEST_KINDS.command, text: request.command }]), { kind: "prose", text: request.details });
    // The command is what the person is allowing: it is shown without a click, not folded behind the summary. So is a plan, in a block of its
    // own; a request to leave the plan mode that brought none has nothing else to show than its details.
    details.open = isOpenByDefault(request);
    actions.className = "row";

    const warning = unseenWarning(request);

    // Allow once stays on offer here: the person may know what the agent is doing. The card must not look like it told them.
    const unsaid = document.createElement("div");

    unsaid.className = "warning";
    unsaid.textContent = "The agent did not send everything about this request, or it was too long to show whole. Allow it only if you know what it does.";

    const toolName = markUnseen(request.tool, { kind: REQUEST_KINDS.tool }).plain;
    const allows: HTMLElement[] = [...allowsWithOthers];

    const buttons = allowButtons(request.options, { command: request.command ?? undefined, kind: request.toolKind, plan: request.plan ?? undefined });

    for (const { label, optionId } of buttons) {
        const allow = button(label, `${label}: ${toolName}`, () => answerRequests(() => globalThis.neoreDevice.acpPermissionAnswer(request.id, optionId)));

        // The one way to allow is filled. Of several, none is: a fill would pick one of the agent's options for the person.
        if (buttons.length === 1) {
            allow.classList.add("primary");
        }

        // A screen reader reads the warning when the button is reached, not only when the card appeared.
        describeWith(allow, warning.id, request.hidesText);
        actions.append(allow);
        allows.push(allow);
    }

    details.append(summary, full, scrollBox(full, summary.textContent, allows).note);

    // As in a question of this computer: no comes first.
    actions.prepend(button("Decline", `Decline: ${toolName}`, () => answerRequests(() => globalThis.neoreDevice.acpPermissionDecline(request.id))));

    if (request.options.length === 0 && !request.detailsComplete && (request.plan !== null || request.toolKind === "switch_mode")) {
        unsaid.textContent = "The plan was too long to show whole, so it cannot be allowed. Ask the agent for a shorter one.";
    }

    // The core leaves out an option that ends the agent's permission checks (`acp_options.rs`).
    const isBypassOnly = request.detailsComplete && request.options.length === 0;

    if (isBypassOnly) {
        unsaid.textContent = "This agent offers no safe way to allow this once, so you can only decline it.";
    }

    box.append(line, ...(request.hidesText ? [warning] : []), ...(!isBypassOnly && request.detailsComplete ? [] : [unsaid]), ...(request.plan === null ? [] : [planBlock(request.plan, allows)]), details, actions);

    return box;
};

const renderRequests = (): void => {
    const bar = $("acp-requests");
    const groups = groupBySession(state.requests);
    const signature = barSignature(state.requests);
    const changed = signature !== state.signature;

    // Redrawing for nothing would re-enable the buttons the guard holds still, and fold the panels the user opened.
    if (!changed) {
        return;
    }

    state.signature = signature;
    bar.hidden = groups.length === 0;
    bar.replaceChildren(
        ...groups.map((group) => {
            const section = document.createElement("div");
            const heading = document.createElement("h2");
            const ids = approveAllIds(group);

            fillUnseen(heading, { kind: "prose", text: `${group.agentLabel} asks (${String(group.requests.length)})` });

            // The ids are the ones drawn here. A request that arrives later redraws the bar, and answers only itself until the user presses again.
            const all
                = ids === undefined
                    ? undefined
                    : button(`Allow all once (${String(ids.length)})`, `Allow all once (${String(ids.length)}): each request from ${group.agentLabel}`, () =>
                        answerRequests(() => globalThis.neoreDevice.acpPermissionAnswerBatch(ids)));

            section.append(heading, ...group.requests.map((request) => requestLine(request, all !== undefined && ids?.includes(request.id) ? [all] : [])));

            if (all !== undefined) {
                all.classList.add("primary");
                section.append(all);
            }

            return section;
        }),
    );

    if (groups.length > 0) {
        const buttons = [...bar.querySelectorAll("button")];

        for (const element of buttons) {
            element.disabled = true;
        }

        clearTimeout(state.guard);
        state.guard = setTimeout(() => {
            if (state.signature === signature) {
                for (const element of buttons) {
                    element.disabled = false;
                }
            }
        }, CLICK_THROUGH_GUARD_MS);
    }
};

const refreshRequests = async (): Promise<void> => {
    state.requests = await globalThis.neoreDevice.acpPermissions();
    renderRequests();

    await refreshQuestions();
};

/** The form questions waiting (`question-card.ts`): kept beside the permission bar, and read with it. */
const questionCards: { bar?: QuestionBar } = {};

const refreshQuestions = async (): Promise<void> => {
    questionCards.bar ??= questionBar($("acp-questions"), {
        answer: async (id, answers) => await globalThis.neoreDevice.acpQuestionAnswer(id, answers),
        decline: async (id) => await globalThis.neoreDevice.acpQuestionDecline(id),
        refresh: async () => await refreshQuestions(),
    });

    const questions = await globalThis.neoreDevice.acpQuestions();

    state.questions = questions.length;
    questionCards.bar.render(questions);
    noteAgents();
};

// ─── Sessions ───────────────────────────────────────────────────────────────

const STATUS_TEXT: Record<SessionSnapshot["status"], string> = {
    busy: "Working…",
    ended: "Ended",
    idle: "Ready",
    starting: "Starting…",
};

const sessionStatusText = ({ status, waitsForServer }: Pick<SessionSummary, "status" | "waitsForServer">): string =>
    waitsForServer === true ? "waiting for the server it is linked to" : STATUS_TEXT[status];

/** Why a turn stopped, with the reset time a usage limit came with. */
const stoppedText = (reason: string, resetAt: number | undefined): string =>
    `Stopped: ${reason.replaceAll("_", " ")}${resetAt === undefined || reason !== "usage_limit" ? "" : `, resets ${new Date(resetAt).toLocaleString()}`}`;

/** What a turn begins with: the person's words, or none when the agent began it itself. */
const openerText = ({ own, user }: SessionSnapshot["turns"][number]): string => (own === true ? "The agent continued on its own" : `You: ${user}`);

/** The person's words that went into the turn from the web or the phone: the agent's own reply's neighbours, not part of it. */
const addedWordsNodes = (words: string): HTMLElement[] => {
    const label = document.createElement("p");
    const added = document.createElement("pre");

    label.className = "muted";
    label.textContent = "You added to the turn:";
    added.textContent = words;

    return [label, added];
};

/** What a turn begins with; a prompt that nobody typed says what sent it. */
const openerNodes = (turn: SessionSnapshot["turns"][number]): HTMLElement[] => {
    const user = document.createElement("p");

    user.className = "user";
    user.textContent = openerText(turn);

    if (turn.sentBy === undefined) {
        return [user];
    }

    const note = document.createElement("p");

    note.className = "muted";
    note.textContent = ORIGINS[turn.sentBy.kind].words.sentBy(turn.sentBy);

    return [note, user];
};

const WITHOUT_PROJECT
    = "An API key or another program started this chat, so it does not use the project's own agent settings, and the project's skills may be missing. Start a chat of your own to use them.";

/** What a rule of the person's allowed in the turn, instead of a question. */
const allowedNodes = ({ allowed = [] }: SessionSnapshot["turns"][number]): HTMLElement[] => {
    if (allowed.length === 0) {
        return [];
    }

    const list = document.createElement("ul");

    list.className = "tools";
    list.append(...allowed.map(({ path, runsLater }) => item(`Allowed by your rule: ${path}${runsLater === true ? " (this file can run by itself later)" : ""}`)));

    return [list];
};

const renderTranscript = (snapshot: SessionSnapshot): void => {
    const box = $("acp-transcript");
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    const nodes: HTMLElement[] = [];

    if (snapshot.withoutProject === true) {
        const note = document.createElement("p");

        note.className = "muted";
        note.textContent = WITHOUT_PROJECT;
        nodes.push(note);
    }

    for (const turn of snapshot.turns) {
        nodes.push(...openerNodes(turn));

        if (turn.thought !== "") {
            const details = document.createElement("details");
            const summary = document.createElement("summary");
            const thought = document.createElement("pre");

            summary.textContent = "Reasoning";
            thought.textContent = turn.thought;
            details.append(summary, thought);
            nodes.push(details);
        }

        if (turn.tools.length > 0) {
            const tools = document.createElement("ul");

            tools.className = "tools";
            tools.append(...turn.tools.map((tool) => item(`${tool.title} — ${TOOL_LABELS[tool.status]}`)));
            nodes.push(tools);
        }

        if (turn.text !== "") {
            const reply = document.createElement("pre");

            reply.textContent = turn.truncated ? `${turn.text}\n[cut: the reply was longer than this window keeps]` : turn.text;
            nodes.push(reply);
        }

        nodes.push(...(turn.added ?? []).flatMap((words) => addedWordsNodes(words)), ...allowedNodes(turn));

        if (turn.stopReason !== undefined && turn.stopReason !== "end_turn") {
            const note = document.createElement("p");

            note.className = "muted";
            note.textContent = stoppedText(turn.stopReason, turn.resetAt);
            nodes.push(note);
        }
    }

    box.replaceChildren(...nodes);

    if (atBottom) {
        box.scrollTop = box.scrollHeight;
    }
};

/** The entry shown as chosen: none of the modes while the one the agent reports still has to be chosen here ({@link renderMode}). */
const shownMode = (mode: SessionSnapshot["mode"]): string => mode === undefined || mode.needsChoice === true ? "" : mode.current;

/**
 * The agent's mode. The list is drawn anew only when it changed, so one that is open stays open while the agent writes. A mode that messages of API keys need
 * chosen here, though the agent reports it already, stands above the list by itself: an entry that is shown as chosen could not be picked.
 */
const renderMode = ({ id, mode, status }: SessionSnapshot): void => {
    const select = $<HTMLSelectElement>("acp-mode");
    const isShown = mode !== undefined && mode.choices.length > 0 && status !== "ended";

    $("acp-mode-box").hidden = !isShown;

    if (!isShown) {
        return;
    }

    const drawn = JSON.stringify([id, mode.choices, mode.needsChoice]);

    if (select.dataset.drawn !== drawn) {
        select.dataset.drawn = drawn;
        const reported = mode.choices.find(({ value }) => value === mode.current)?.name ?? mode.current;

        select.replaceChildren(
            ...[...mode.needsChoice === true ? [{ name: `${reported}, as the agent reports it`, value: "" }] : [], ...mode.choices].map(({ name, value }) => {
                const option = document.createElement("option");

                option.value = value;
                option.textContent = name;
                option.disabled = value === "";

                return option;
            }),
        );
    }

    select.disabled = status === "starting";

    if (select.value !== shownMode(mode)) {
        select.value = shownMode(mode);
    }
};

const renderSession = (snapshot: SessionSnapshot | undefined): void => {
    $("acp-session").hidden = snapshot === undefined;

    if (snapshot === undefined) {
        return;
    }

    const ended = snapshot.status === "ended";

    $("acp-session-title").textContent = `${snapshot.agentLabel} in ${snapshot.folder}`;
    $("acp-session-status").textContent = ended && snapshot.endReason !== undefined ? `Ended: ${snapshot.endReason}` : sessionStatusText(state.sessions.find((session) => session.id === snapshot.id) ?? snapshot);
    renderTranscript(snapshot);
    $("acp-queued").replaceChildren(...snapshot.queued.map((prompt, index) => item(`Waiting (${String(index + 1)}): ${prompt}`)));
    $<HTMLButtonElement>("acp-send").disabled = ended || snapshot.status === "starting";
    $<HTMLButtonElement>("acp-stop").disabled = snapshot.status !== "busy";
    $<HTMLButtonElement>("acp-end").textContent = ended ? "Remove session" : "End session";
    renderMode(snapshot);
    // Only Neore's own agent keeps records of its sessions: the manager says which session has one.
    $("acp-delete-saved").hidden = snapshot.saved !== true;
};

/** An approval is for one agent in one folder: it covers every session of that agent there, and no other agent's. */
const hookStateText = (phase: HooksView["state"], agent: string): string => {
    const scope = `any session of ${agent} in this folder`;
    const text: Record<HooksView["state"], string> = {
        approved: `Approved for ${scope}. File events and the manual hooks below can prompt it.`,
        changed: `This file changed since you approved it for ${scope}. Nothing fires until you approve it again.`,
        invalid: "This file is not a valid hooks file, so nothing fires.",
        none: "",
        unapproved: `Not approved. Nothing fires until you approve this file for ${scope}.`,
    };

    return text[phase];
};

const hookWhen = (hook: HooksView["hooks"][number]): string => hook.event === "manual" ? "Run by a button" : `When a file matching ${hook.glob ?? ""} is ${hook.event}`;

/** `approve`: the button that approves the whole file, if it waits for that. */
const hookLine = (view: HooksView, sessionId: string, hook: HooksView["hooks"][number], approve: HTMLElement | undefined): HTMLLIElement => {
    const li = document.createElement("li");
    const title = document.createElement("strong");
    const when = document.createElement("span");
    const sends = document.createElement("div");
    const prompt = document.createElement("pre");

    title.textContent = hook.name;
    when.className = "muted";
    when.textContent = ` — ${hookWhen(hook)}. Sends:`;
    prompt.textContent = hook.prompt;

    const allows: HTMLElement[] = approve === undefined ? [] : [approve];
    let run: HTMLElement | undefined;

    if (hook.event === "manual" && view.state === "approved" && view.hash !== undefined) {
        const { hash } = view;

        run = button("Run", `Run the hook ${hook.name}`, () => guarded(async () => {
            // A button drawn for another session than the one on show never sends anything.
            if (!hooksPanel.model.canAct(sessionId, state.selected)) {
                return;
            }

            await globalThis.neoreDevice.acpHookRun(sessionId, hook.id, hash);
            $("acp-notice").textContent = `${hook.name} sent to the agent.`;
        }));
        allows.push(run);
    }

    sends.className = "hook-sends";
    sends.append(prompt, scrollBox(prompt, `What ${hook.name} sends`, allows).note);
    li.append(title, when, sends, ...(run === undefined ? [] : [run]));

    return li;
};

/** Streamed text re-renders the session many times a second; the file is read again at most this often unless the session or its status changed. */
const HOOKS_REFRESH_MS = 1500;
const hooksPanel: { drawn: number; model: HooksPanelModel; read?: { at: number; id: string; status: string }; serial: number; sessionId?: string; trailing?: ReturnType<typeof setTimeout> } = {
    drawn: 0,
    model: new HooksPanelModel(),
    serial: 0,
};

/** Empties the panel at once: nothing drawn for another session (or none) may stay on screen, with a button that still works. */
const clearHooks = (): void => {
    hooksPanel.model.clear();
    hooksPanel.sessionId = undefined;
    hooksPanel.serial += 1;
    hooksPanel.drawn += 1;
    hooksPanel.read = undefined;
    clearTimeout(hooksPanel.trailing);
    hooksPanel.trailing = undefined;
    $("acp-hooks").hidden = true;
    $("acp-hooks-list").replaceChildren();
    $("acp-hooks-actions").replaceChildren();
    $("acp-hooks-state").textContent = "";
};

const readHooks = async (snapshot: SessionSnapshot): Promise<HooksView> => {
    try {
        return snapshot.status === "ended" ? { hooks: [], state: "none", watching: false } : await globalThis.neoreDevice.acpHooks(snapshot.id);
    } catch {
        return { hooks: [], state: "none", watching: false };
    }
};

const drawHooks = (snapshot: SessionSnapshot, view: HooksView, approveDelayMs: number): void => {
    hooksPanel.drawn += 1;

    const mine = hooksPanel.drawn;
    const panel = $("acp-hooks");

    panel.hidden = view.state === "none";
    const unwatched = view.state !== "invalid" && !view.watching ? " The folder is not being watched, so file hooks cannot fire; manual hooks still work." : "";

    $("acp-hooks-state").textContent = `${view.state === "invalid" ? `${hookStateText("invalid", snapshot.agentLabel)} ${view.error ?? ""}` : hookStateText(view.state, snapshot.agentLabel)}${unwatched}`;

    const actions: HTMLElement[] = [];
    let approval: HTMLElement | undefined;
    const { hash } = view;

    if (hash !== undefined && (view.state === "unapproved" || view.state === "changed")) {
        const approve = button(`Approve for ${snapshot.agentLabel} in this folder`, "Approve the hooks file shown above for this agent in this folder", () => guarded(async () => {
            if (!hooksPanel.model.canAct(snapshot.id, state.selected) || approve.disabled) {
                return;
            }

            await globalThis.neoreDevice.acpHooksApprove(snapshot.id, hash);
            await renderHooks(snapshot, true, true);
        }));

        // The button is held back for a moment after it is drawn, so a click aimed at something else cannot land on it.
        approve.disabled = approveDelayMs > 0;

        if (approveDelayMs > 0) {
            setTimeout(() => {
                if (hooksPanel.drawn === mine) {
                    approve.disabled = false;
                }
            }, approveDelayMs);
        }

        approval = approve;
        actions.push(approve);
    }

    $("acp-hooks-list").replaceChildren(...view.hooks.map((hook) => hookLine(view, snapshot.id, hook, approval)));

    if (view.state === "approved" || view.state === "changed") {
        actions.push(button("Revoke approval", "Revoke the approval of this hooks file", () => guarded(async () => {
            if (!hooksPanel.model.canAct(snapshot.id, state.selected)) {
                return;
            }

            await globalThis.neoreDevice.acpHooksRevoke(snapshot.id);
            await renderHooks(snapshot, true, true);
        })));
    }

    $("acp-hooks-actions").replaceChildren(...actions);
};

/** The file changed while an Approve button for the old one was on screen: nothing is swapped in under the person's pointer. */
const drawHooksChanged = (snapshot: SessionSnapshot): void => {
    hooksPanel.drawn += 1;
    $("acp-hooks").hidden = false;
    $("acp-hooks-state").textContent = "The hooks file changed — review again. Nothing was approved.";
    $("acp-hooks-list").replaceChildren();
    $("acp-hooks-actions").replaceChildren(button("Review the hooks again", "Read the changed hooks file and show it in full", () => guarded(async () => {
        await renderHooks(snapshot, true, true);
    })));
};

/** `review`: the person asked for this read (after approving, revoking or "review again"), so it replaces what is on screen. */
const renderHooks = async (snapshot: SessionSnapshot, force = false, review = false): Promise<void> => {
    const now = Date.now();

    // Another session than the panel was last drawn for: its buttons go before anything of this one is read.
    if (hooksPanel.sessionId !== snapshot.id) {
        clearHooks();
        hooksPanel.sessionId = snapshot.id;
    }

    if (!force && hooksPanel.read?.id === snapshot.id && hooksPanel.read.status === snapshot.status && now - hooksPanel.read.at < HOOKS_REFRESH_MS) {
        // A change that arrives inside the window (the file itself being edited, say) is still read once the window is over.
        hooksPanel.trailing ??= setTimeout(() => {
            hooksPanel.trailing = undefined;

            if (state.selected === snapshot.id) {
                renderHooks(snapshot, true);
            }
        }, HOOKS_REFRESH_MS);

        return;
    }

    hooksPanel.read = { at: now, id: snapshot.id, status: snapshot.status };
    hooksPanel.serial += 1;

    const mine = hooksPanel.serial;
    const view = await readHooks(snapshot);

    // Another session was opened, or the panel was emptied, while the file was read.
    if (mine !== hooksPanel.serial) {
        return;
    }

    const step = review ? hooksPanel.model.review(snapshot.id, state.selected, view) : hooksPanel.model.receive(snapshot.id, state.selected, view);

    if (step.kind === "show") {
        drawHooks(snapshot, step.view, step.approveDelayMs);
    } else if (step.kind === "notice") {
        drawHooksChanged(snapshot);
    }
};

/** How often the open session's listening ports are read again; a server can start without any session event. */
const PORTS_POLL_MS = 5000;
const MAX_QUIET_SKIPS = 5;

/** The newest port read. A read that finishes after a newer one is dropped, so an older answer never replaces a newer one. */
const portsRead = { busy: false, canShare: false, latest: 0, previews: new Map<string, string>(), quiet: 0, shown: undefined as string | undefined, skip: 0 };

/**
 * The one place the open session changes. The previous session's ports must not stay on screen under the new one:
 * pending reads are dropped, the rows go, and the new session's ports are read at once.
 */
const selectSession = (id: string | undefined): void => {
    state.selected = id;
    promptDrafts.select(id);
    refusedPrompts.select(id);
    portsRead.latest += 1;
    portsRead.quiet = 0;
    portsRead.shown = undefined;
    portsRead.skip = 0;
    portsRead.previews = new Map();
    $("acp-ports-status").textContent = id === undefined ? "" : "Loading ports…";
    $("acp-ports-list").replaceChildren(...id === undefined ? [item("None.")] : []);
    // The previous session's processes must not stay under the new one: the panel empties, and shows again once the list says this session has some.
    processesPanel.select(id);
    hideProcesses();

    if (id === undefined) {
        portsRead.busy = false;
    } else {
        refreshPorts();
    }
};

/** Writes the ports status only when its words change, so the live region does not announce the same text again. */
const setPortsStatus = (text: string): void => {
    const status = $("acp-ports-status");

    if (status.textContent !== text) {
        status.textContent = text;
    }
};

/** One more read with nothing to show: the next reads are spaced out, up to every 30 s. A server or an Open starts over. */
const portsQuiet = (quiet: boolean): void => {
    portsRead.quiet = quiet ? portsRead.quiet + 1 : 0;
    portsRead.skip = Math.min(portsRead.quiet, MAX_QUIET_SKIPS);
};

const ALL_INTERFACES: ReadonlySet<string> = new Set(["0.0.0.0", "*", "::"]);

/** What a row says of the share of its preview. The end is a time of day: the row is not drawn again as the minutes pass. */
const shareWords = (share: ShareMark | undefined): string => {
    if (share === undefined) {
        return "";
    }

    if (share.state === "unshared") {
        return `, no longer shared: ${share.reason}`;
    }

    const until = new Date(share.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

    return share.connected ? `, shared with your other devices until ${until}` : ", connecting to share it with your other devices…";
};

/** The button that shares an open preview, or stops that. None in a build that cannot share. */
const shareButton = (selected: string | undefined, port: PortRow): HTMLElement[] => {
    if (!portsRead.canShare) {
        return [];
    }

    const hasFocus = (): boolean => $("acp-ports-list").contains(document.activeElement);
    const server = `${port.name} on port ${String(port.port)}`;

    return port.preview?.state === "open" && port.preview.share?.state === "shared"
        ? [button("Stop sharing", `Stop sharing the preview of ${server} with your other devices`, () => guarded(() => unsharePreview(selected, hasFocus())))]
        : [button("Share…", `Share the preview of ${server} with your other devices`, () => guarded(() => sharePreview(selected, port, hasFocus())))];
};

const showPorts = (selected: string | undefined, ports: Awaited<ReturnType<typeof globalThis.neoreDevice.acpPorts>>): void => {
    portsQuiet(ports.length === 0);

    // The same ports for the same session are already on screen: leave the rows and the status alone.
    const shownKey = JSON.stringify([selected, ports]);

    if (shownKey === portsRead.shown) {
        return;
    }

    portsRead.shown = shownKey;
    // The status region is polite and live, so a server that starts or stops is announced, once per change.
    const servers = ports.length === 1 ? "1 server listening." : `${String(ports.length)} servers listening.`;

    // A preview that ended on its own while its server keeps listening is said here too: the row's text is not live.
    const { announcements, seen } = previewTransitions(portsRead.previews, ports);

    portsRead.previews = seen;
    setPortsStatus([ports.length === 0 ? "No servers listening." : servers, ...announcements].join(" "));
    $("acp-ports-list").replaceChildren(
        ...ports.length === 0
            ? []
            : ports.map((port) => {
                const label = `Port ${String(port.port)} on ${port.address} — ${port.name} (process ${String(port.pid)})`;
                // A server on every interface is open to the network, not only to this computer.
                const reach = ALL_INTERFACES.has(port.address) ? ", also reachable from your network" : "";

                // The agent's own server ends with the session, not from here.
                if (port.agent) {
                    return item(`${label}, the agent itself`);
                }

                const stop = button("Stop", `Stop ${port.name} (process ${String(port.pid)}) on port ${String(port.port)}, address ${port.address}`, () => {
                    guarded(() => stopPort(selected, port, $("acp-ports-list").contains(document.activeElement)));
                });

                // A preview opens in its own window on this computer; the main process checks the server again and builds the address itself.
                if (port.preview?.state === "open") {
                    return item(
                        `${label}${reach}, preview open${shareWords(port.preview.share)}`,
                        button("Close preview", `Close the preview of ${port.name} on port ${String(port.port)}`, () => {
                            guarded(() => closePreview(selected, $("acp-ports-list").contains(document.activeElement)));
                        }),
                        ...shareButton(selected, port),
                        stop,
                    );
                }

                return item(
                    port.preview?.state === "ended" ? `${label}${reach}, preview closed: ${port.preview.reason}` : `${label}${reach}`,
                    button("Open preview", `Open a preview of ${port.name} on port ${String(port.port)} in a window on this computer`, () => {
                        guarded(() => openPreview(selected, port, $("acp-ports-list").contains(document.activeElement)));
                    }),
                    stop,
                );
            }),
    );
};

/** The processes a stop is running for, until the list is read again: a repeat click on the same row is ignored meanwhile. */
const stopping = new Map<string, string>();

/** The servers a preview is being opened for, until the main process answers: a repeat click on the same row is ignored meanwhile. */
const previewing = new Set<string>();

/** The redrawn list no longer has the button that was pressed: focus that fell to the page goes to the list. */
const keepListFocus = (hadFocus: boolean): void => {
    if (hadFocus && (document.activeElement === null || document.activeElement === document.body)) {
        $("acp-ports-list").focus();
    }
};

/** Asks the main process to open a listed server in a preview window; a refusal says why in the ports status line. */
const openPreview = async (
    selected: string | undefined,
    port: Awaited<ReturnType<typeof globalThis.neoreDevice.acpPorts>>[number],
    hadFocus: boolean,
): Promise<void> => {
    // The row was drawn for another session: its pid may mean nothing here, so nothing is opened.
    if (selected === undefined || state.selected !== selected) {
        return;
    }

    const key = JSON.stringify([selected, port.pid, port.startedAt, port.name, port.port]);

    if (previewing.has(key)) {
        return;
    }

    previewing.add(key);
    setPortsStatus(`Opening a preview of ${port.name} on port ${String(port.port)}…`);

    try {
        const result = await globalThis.neoreDevice.acpPreviewOpen(selected, { name: port.name, pid: port.pid, port: port.port, startedAt: port.startedAt });

        // Another session was opened during the check: its own list is on screen now.
        if (state.selected !== selected) {
            return;
        }

        portsRead.quiet = 0;
        portsRead.shown = undefined;
        await refreshPorts();
        keepListFocus(hadFocus);

        // An ended session's servers are already cleared: a late reason must not come back over that.
        const sessionEnded = state.sessions.find((session) => session.id === selected)?.status === "ended";

        if (!sessionEnded && state.selected === selected && !result.opened) {
            setPortsStatus(`The preview of ${port.name} on port ${String(port.port)} was not opened: ${result.reason}.`);
            // The next read redraws the list, which brings the count back instead of leaving this reason up.
            portsRead.shown = undefined;
        }
    } catch (error) {
        // Another session was opened during the check: its window is not the place for this error.
        if (state.selected !== selected) {
            return;
        }

        portsRead.shown = undefined;
        refreshPorts();

        throw error;
    } finally {
        previewing.delete(key);
    }
};

const readPortsAgain = async (hadFocus: boolean): Promise<void> => {
    portsRead.quiet = 0;
    portsRead.shown = undefined;
    await refreshPorts();
    keepListFocus(hadFocus);
};

/** Asks the main process to share the open preview; it asks the person in a question of the system's. A refusal says why in the status line. */
const sharePreview = async (selected: string | undefined, port: PortRow, hadFocus: boolean): Promise<void> => {
    if (selected === undefined || state.selected !== selected) {
        return;
    }

    const result = await globalThis.neoreDevice.acpPreviewShare(selected);

    // Another session was opened meanwhile: its window is not the place for this.
    if (state.selected !== selected) {
        return;
    }

    await readPortsAgain(hadFocus);

    if (state.selected === selected) {
        setPortsStatus(
            result.shared
                ? `The preview of port ${String(port.port)} is shared. Open this chat on your other device to see it.`
                : `The preview of port ${String(port.port)} was not shared: ${result.reason}.`,
        );
    }
};

const unsharePreview = async (selected: string | undefined, hadFocus: boolean): Promise<void> => {
    if (selected === undefined || state.selected !== selected) {
        return;
    }

    await globalThis.neoreDevice.acpPreviewUnshare(selected);
    await readPortsAgain(hadFocus);
};

const closePreview = async (selected: string | undefined, hadFocus: boolean): Promise<void> => {
    if (selected === undefined || state.selected !== selected) {
        return;
    }

    await globalThis.neoreDevice.acpPreviewClose(selected);
    portsRead.quiet = 0;
    portsRead.shown = undefined;
    await refreshPorts();
    keepListFocus(hadFocus);
};

/** Ends one listed server, then reads the list again; a stop that did not end says why in the ports status line. */
const stopPort = async (
    selected: string | undefined,
    port: Awaited<ReturnType<typeof globalThis.neoreDevice.acpPorts>>[number],
    hadFocus: boolean,
): Promise<void> => {
    // The row was drawn for another session: its pid may mean nothing here, so nothing is stopped.
    if (selected === undefined || state.selected !== selected) {
        return;
    }

    const key = JSON.stringify([selected, port.pid, port.startedAt, port.name]);

    if (stopping.has(key)) {
        return;
    }

    const label = `Stopping ${port.name} on port ${String(port.port)}…`;

    stopping.set(key, label);
    // A stop can take the whole grace period: say it started. Reads of an unchanged list leave this up until it answers.
    setPortsStatus(label);

    try {
        let result: Awaited<ReturnType<typeof globalThis.neoreDevice.acpPortStop>>;

        try {
            result = await globalThis.neoreDevice.acpPortStop(selected, { name: port.name, pid: port.pid, startedAt: port.startedAt });
        } catch (error) {
            // Another session was opened during the stop: its window is not the place for this error.
            if (state.selected !== selected) {
                return;
            }

            // The error is shown on its own; the count comes back in place of "Stopping…".
            portsRead.shown = undefined;
            refreshPorts();

            throw error;
        }

        // Another session was opened during the stop: its own list is on screen now.
        if (state.selected !== selected) {
            return;
        }

        portsRead.quiet = 0;

        // An ended stop brings the count back; one that did not end writes its reason below, over "Stopping…" alone.
        if (result.ended) {
            portsRead.shown = undefined;
        }

        await refreshPorts();

        // An ended session's servers are already cleared: neither a late reason nor a "Stopping…" may come back over that.
        const sessionEnded = state.sessions.find((session) => session.id === selected)?.status === "ended";
        // Another stop in this session is still running: its "Stopping…" comes back over the count this one brought.
        const other = [...stopping].find(([entry]) => entry !== key && (JSON.parse(entry) as unknown[])[0] === selected);

        if (other !== undefined && !sessionEnded && result.ended && state.selected === selected) {
            setPortsStatus(other[1]);
        }

        keepListFocus(hadFocus);

        if (!sessionEnded && !result.ended && state.selected === selected) {
            setPortsStatus(`${port.name} on port ${String(port.port)} did not end: ${result.reason}.`);
            // The next read redraws the list, which brings the count back instead of leaving this reason up.
            portsRead.shown = undefined;
        }
    } finally {
        stopping.delete(key);
    }
};

/**
 * A read that fails (a tool missing, a timeout) is said where the list is. It backs off like an empty read, so a
 * computer without the tools is not re-read every 5 s, and the same failure is not announced again.
 */
const showPortsFailure = (error: unknown): void => {
    portsQuiet(true);
    setPortsStatus(`Ports cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    portsRead.shown = undefined;
    $("acp-ports-list").replaceChildren();
};

const refreshPorts = async (): Promise<void> => {
    const { selected } = state;

    portsRead.latest += 1;
    portsRead.busy = true;
    const read = portsRead.latest;
    let outcome: { error: unknown } | { ports: Awaited<ReturnType<typeof globalThis.neoreDevice.acpPorts>> };

    try {
        const [ports, canShare] = await Promise.all([
            selected === undefined ? [] : globalThis.neoreDevice.acpPorts(selected),
            globalThis.neoreDevice.acpPreviewShareOffered(),
        ]);

        // The same for the whole life of the app: a build has a domain for shared previews, or it has none.
        portsRead.canShare = canShare;
        outcome = { ports };
    } catch (error: unknown) {
        outcome = { error };
    }

    // A newer read started, or another session was opened while this one was read: its answer is dropped.
    if (read !== portsRead.latest) {
        return;
    }

    portsRead.busy = false;

    if (state.selected !== selected) {
        return;
    }

    if ("ports" in outcome) {
        showPorts(selected, outcome.ports);
    } else {
        showPortsFailure(outcome.error);
    }
};

// ─── Background processes of Neore's own agent (arm s4b) ────────────────────

const processesPanel = new ProcessesPanelModel();

/** The rows on screen by id, state and command (not the runtime, which is updated in place), so an unchanged list is not redrawn under a focused button. */
const processesView: { shown: string | undefined } = { shown: undefined };

const setProcessesStatus = (text: string): void => {
    const status = $("acp-processes-status");

    if (status.textContent !== text) {
        status.textContent = text;
    }
};

const hideProcesses = (): void => {
    $("acp-processes").hidden = true;
    $("acp-processes-status").textContent = "";
    $("acp-processes-list").replaceChildren();
    processesView.shown = undefined;
};

const showProcesses = (selected: string, rows: ProcessRow[]): void => {
    const key = JSON.stringify([selected, rows.map((row) => [row.id, row.state, row.exitCode, row.signal, row.command])]);
    const list = $("acp-processes-list");

    if (key === processesView.shown) {
        // Same rows: only the runtime and the output moved, so the words are rewritten where they stand and the buttons keep focus.
        const labels = list.querySelectorAll<HTMLElement>(":scope > li > span:first-child");

        for (const [index, row] of rows.entries()) {
            const label = labels.item(index);

            if (label.textContent !== rowText(row)) {
                label.textContent = rowText(row);
            }
        }

        return;
    }

    processesView.shown = key;
    setProcessesStatus(statusText(rows));
    list.replaceChildren(
        ...rows.length === 0
            ? [item("None.")]
            : rows.map((row) => {
                if (row.state !== "running") {
                    return item(rowText(row));
                }

                return item(
                    rowText(row),
                    button("Stop", stopLabel(row), () => {
                        guarded(() => stopProcess(selected, row, list.contains(document.activeElement)));
                    }),
                );
            }),
    );
};

/** Reads the open session's processes from the agent. A read that is not the newest, or is for a session no longer open, is dropped. */
const refreshProcesses = async (force = false): Promise<void> => {
    const { selected } = state;

    if (selected === undefined || $("acp-processes").hidden || !processesPanel.due(Date.now(), force)) {
        return;
    }

    const token = processesPanel.begin(Date.now());
    let rows: ProcessRow[];

    try {
        rows = await globalThis.neoreDevice.acpProcesses(selected);
    } catch (error: unknown) {
        if (processesPanel.accepts(token, selected)) {
            processesView.shown = undefined;
            setProcessesStatus(`Background processes cannot be read: ${error instanceof Error ? error.message : String(error)}`);
        }

        return;
    }

    if (processesPanel.accepts(token, selected)) {
        showProcesses(selected, rows);
    }
};

/** Shows the panel for a session whose agent has process control, hides it for any other, and reads it. */
const syncProcesses = (control: boolean): void => {
    const panel = $("acp-processes");

    if (!control) {
        if (!panel.hidden) {
            hideProcesses();
        }

        return;
    }

    if (panel.hidden) {
        panel.hidden = false;
        processesView.shown = undefined;
        setProcessesStatus("Loading background processes…");
        refreshProcesses(true);
    } else {
        refreshProcesses();
    }
};

/** Ends one process the agent keeps. The agent is told by a note on its next result; this is not a message to it. */
const stopProcess = async (selected: string, row: ProcessRow, hadFocus: boolean): Promise<void> => {
    // The row was drawn for another session, or this one is already being stopped: nothing is sent.
    if (state.selected !== selected || !processesPanel.beginStop(selected, row.id)) {
        return;
    }

    setProcessesStatus(`Stopping ${row.id}…`);

    try {
        const result = await globalThis.neoreDevice.acpProcessStop(selected, row.id);

        // Another session was opened during the stop: its own panel is on screen now.
        if (state.selected !== selected) {
            return;
        }

        processesView.shown = undefined;
        await refreshProcesses(true);

        if (hadFocus && (document.activeElement === null || document.activeElement === document.body)) {
            $("acp-processes-list").focus();
        }

        if (state.selected === selected) {
            setProcessesStatus(result.state === "running" ? `${result.id} did not end yet; it is still running.` : `${result.id} ${stateText(result)}.`);
        }
    } catch (error) {
        if (state.selected === selected) {
            processesView.shown = undefined;
            refreshProcesses(true);
        }

        throw error;
    } finally {
        processesPanel.endStop(row.id);
    }
};

/** Counts session-list reads, so an older answer never replaces a newer one. */
const sessionsRead = { latest: 0 };

const refreshSessions = async (): Promise<void> => {
    sessionsRead.latest += 1;

    const read = sessionsRead.latest;
    const selectedAtStart = state.selected;
    const sessions = await globalThis.neoreDevice.acpSessions();

    // A newer read started meanwhile: its answer is the one to show.
    if (read !== sessionsRead.latest) {
        return;
    }

    state.sessions = sessions;

    // Only the session that was open when this list was read can be missing from it; one opened since is newer.
    if (state.selected !== undefined && state.selected === selectedAtStart && state.sessions.every((session) => session.id !== state.selected)) {
        selectSession(undefined);
    }

    // The panel of background processes is there only for a session whose agent says it keeps some (the arm is on).
    syncProcesses(state.sessions.find((session) => session.id === state.selected)?.processControl === true);

    // An ended session has no processes left, so its servers go at once rather than at the next (possibly backed-off) read.
    if (state.sessions.find((session) => session.id === state.selected)?.status === "ended") {
        // A read still in flight was taken while the agent ran: it must not bring its servers back.
        portsRead.latest += 1;
        portsRead.busy = false;
        showPorts(state.selected, []);
    }

    $("acp-sessions").replaceChildren(
        ...state.sessions.length === 0
            ? [item("Nothing is running.")]
            : state.sessions.map((session) => {
                const row = item(
                    {
                        detail: `${sessionStatusText(session)}${session.queued > 0 ? `, ${String(session.queued)} waiting` : ""} · ${session.folder}`,
                        title: session.agentLabel,
                    },
                    button("Open", `Open the session with ${session.agentLabel} in ${session.folder}`, () => {
                        selectSession(session.id);
                        openPage("session");
                        refreshSessions();
                    }),
                );

                row.dataset.status = session.status;

                return row;
            }),
    );
    noteAgents();

    // After the rows are drawn: the keyboard goes to one of them.
    if (state.selected === undefined && isPageOpen("session")) {
        openPage("home");
    }

    const { selected } = state;
    const snapshot = selected === undefined ? undefined : await globalThis.neoreDevice.acpSession(selected);

    // Another session was opened while this one loaded: its own refresh draws it.
    if (state.selected !== selected) {
        return;
    }

    renderSession(snapshot);

    // Only a snapshot of the session that is shown now may touch the prompt box (the guard above).
    if (selected !== undefined && snapshot !== undefined) {
        refusedPrompts.apply(selected, snapshot.refused);
    }

    if (snapshot === undefined) {
        clearHooks();
    } else {
        await renderHooks(snapshot);
    }
};

const selectedId = (): string => {
    if (state.selected === undefined) {
        throw new Error("open a session first");
    }

    return state.selected;
};

/** What the native confirmation shows whole; it refuses anything longer. */
const MAX_CONFIRM_CHARS = 1000;

export const initAcp = async (): Promise<void> => {
    $("acp-agent-form").addEventListener("submit", (event) => {
        event.preventDefault();
        guarded(async () => {
            const label = field("acp-name").trim();
            const command = field("acp-command").trim();

            if (label === "" || command === "") {
                throw new Error("A name and a command are required.");
            }

            const args = field("acp-args")
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean);

            // The exact command line, confirmed once more: it will run as you.
            const question = `Add “${label}”? This computer will run:\n\n${[command, ...args].join(" ")}`;

            if (question.length > MAX_CONFIRM_CHARS) {
                throw new Error("The command line is too long to confirm. Shorten the name, command or arguments.");
            }

            if (!await globalThis.neoreDevice.confirm(question)) {
                return;
            }

            state.view = await savedView({ args, command, key: slug(label), label, op: "saveAgent" });
            ($("acp-agent-form") as HTMLFormElement).reset();
            renderAgents();
        });
    });

    $("acp-registry-form").addEventListener("submit", (event) => {
        event.preventDefault();
        guarded(async () => {
            state.searchSerial += 1;

            const mine = state.searchSerial;
            const found = await globalThis.neoreDevice.acpRegistrySearch(field("acp-registry-query"));

            // A newer search was submitted meanwhile: its answer is the one to show.
            if (mine !== state.searchSerial) {
                return;
            }

            renderRegistry(found);
            // The notice is the page's live region: a list that changes silently is invisible to a screen reader.
            $("acp-notice").textContent = `${String(found.length)} ${found.length === 1 ? "agent" : "agents"} found.`;
        });
    });

    $("acp-env-form").addEventListener("submit", (event) => {
        event.preventDefault();
        guarded(async () => {
            const agentKey = $<HTMLSelectElement>("acp-env-scope").value || undefined;

            state.view = await savedView({ agentKey, name: field("acp-env-name").trim(), op: "setEnv", value: field("acp-env-value") });
            // The value is not kept anywhere in the page once it is saved.
            ($("acp-env-form") as HTMLFormElement).reset();
            renderAgents();
        });
    });

    const promptSubmit = new PromptSubmit(
        promptDrafts,
        async (sessionId, prompt) => {
            if (sessionId === undefined) {
                throw new Error("open a session first");
            }

            await globalThis.neoreDevice.acpSend(sessionId, prompt, promptDrafts.isTyped(sessionId));
            refusedPrompts.sent(sessionId);
        },
    );

    $("acp-prompt").addEventListener("input", (event) => {
        if ((event as InputEvent).inputType.startsWith("history")) {
            promptDrafts.undone();
        }
    });

    $("acp-prompt-form").addEventListener("submit", (event) => {
        event.preventDefault();
        guarded(() => promptSubmit.submit());
    });

    $("acp-mode").addEventListener("change", () => {
        guarded(async () => {
            const select = $<HTMLSelectElement>("acp-mode");
            const id = selectedId();

            try {
                await globalThis.neoreDevice.acpSessionMode(id, select.value);
            } catch (error) {
                // The agent did not take it: what is shown is the mode it is in.
                const { mode } = await globalThis.neoreDevice.acpSession(id);

                select.value = shownMode(mode);

                throw error;
            }
        });
    });
    $("acp-stop").addEventListener("click", () => guarded(() => globalThis.neoreDevice.acpCancel(selectedId())));
    $("acp-delete-saved").addEventListener("click", deleteSavedRecord);
    $("acp-delete-all-saved").addEventListener("click", deleteAllSavedSessions);
    $("acp-end").addEventListener("click", () => {
        guarded(async () => {
            const id = selectedId();

            await (state.sessions.find((session) => session.id === id)?.status === "ended" ? globalThis.neoreDevice.acpForget(id) : globalThis.neoreDevice.acpClose(id));
            await refreshSessions();
        });
    });

    $("acp-cleanup-dev").addEventListener("submit", (event) => {
        event.preventDefault();
        guarded(async () => {
            const asOf = parseCleanupDate($<HTMLInputElement>("acp-cleanup-date").value);

            if (asOf === undefined) {
                $("acp-notice").textContent = "Pick the day to run the cleanup as of.";

                return;
            }

            renderCleanup(await globalThis.neoreDevice.acpWorktreeRunCleanup(asOf));
            state.view = await globalThis.neoreDevice.acpView();
            renderAgents();
            $("acp-notice").textContent = "The cleanup ran as of that day.";
        });
    });

    $("acp-import-close").addEventListener("click", () => {
        state.importing = undefined;
        renderImport();
    });

    setInterval(() => {
        if (!document.hidden) {
            refreshProcesses();
        }
    }, PROCESSES_POLL_MS);

    setInterval(() => {
        // A slow read is let finish: a new one every poll would supersede it each time and nothing would ever show.
        if (portsRead.skip > 0) {
            portsRead.skip -= 1;

            return;
        }

        if (state.selected !== undefined && !document.hidden && !portsRead.busy) {
            refreshPorts();
        }
    }, PORTS_POLL_MS);

    globalThis.neoreDevice.onAcpChanged(async () => {
        try {
            await Promise.all([refreshRequests(), refreshSessions(), refreshReports(), refreshCleanup(), refreshInterrupted(), refreshTooLarge(), refreshAttempts()]);
        } catch (error) {
            showError(error);
        }
    });

    await guarded(async () => {
        state.view = await globalThis.neoreDevice.acpView();
        state.filesLast = await globalThis.neoreDevice.hostFilesLast();
        renderAgents();
        await Promise.all([refreshRequests(), refreshSessions(), refreshReports(), refreshCleanup(), refreshInterrupted(), refreshTooLarge(), refreshAttempts()]);
    });

    // The window comes back to the front: "Last viewed from the app" may have moved while it was behind. Not through `guarded`, which
    // would clear a message the person has not read yet.
    window.addEventListener("focus", async () => {
        try {
            const last = await globalThis.neoreDevice.hostFilesLast();

            if (JSON.stringify(last) !== JSON.stringify(state.filesLast)) {
                state.filesLast = last;
                renderFolders();
            }
        } catch {
            // The shell is going away: the note stays as it was.
        }
    });
};
