/**
 * The LOCAL device window's page. It is the only place a device call or a pairing is approved,
 * and where shared folders, local MCP servers and allow rules are managed. Bundled as a classic
 * script (`device.js`); it reaches the main process only through `window.neoreDevice`.
 *
 * Everything in a prompt came from a model or the network, so it is rendered
 * with textContent only — never as HTML.
 */
import { markUnseen, UNSEEN_WARNING } from "@neore/ai/utils/unseen-text";

import { describeLink, multiplexingNote } from "../link-status";
import { NETWORK_LABELS } from "../network-labels";
import { promptHeading, promptOrigin } from "../prompt-origin";
import { deletedNote, removalNote } from "../saved-sessions";
import type { FileEntry, HostView, McpServer, McpServerStatus, NetworkTier, Prompt, SettingsView, TouchIdAnswer } from "../types";
import { initAcp } from "./acp-page";
import { initAgentUsage } from "./agent-usage-card";
import { initUsageSources, SOURCE_TEXT, sourceBoxId, SWITCH_QUESTION } from "./agent-usage-sources";
import { initBrowser } from "./browser-card";
import { ipcMessage } from "./dom";
import type { ConfirmedUnder } from "./guidance-switch";
import { confirmationEpochs, failureText, GuidanceFailures } from "./guidance-switch";
import { initInference } from "./inference-panel";
import { initLidSwitch } from "./lid-switch";
import { initLoadCard } from "./load-card";
import { initMcpCommands } from "./mcp-commands-panel";
import { initMcpImport } from "./mcp-import-panel";
import { initPages, setPageNote, switchesOn } from "./pages";
import { initPreviewDirect } from "./preview-direct";
import { noteForRoot } from "./root-note";
import type { ScrollBox } from "./scroll-box";
import { describeWith, scrollBox } from "./scroll-box";
import { confirmOnEnter, isSecretPrompt } from "./secret-field";
import { serverAgentsSection } from "./server-agents";
import { defaultServerTier, networkUnrestricted, serverNeedsAttention, serverSandboxText, tierAvailable } from "./server-network";
import { routeText, serverRoutes } from "./server-routes";
import { sudoDetail } from "./sudo-prompt";
import { touchIdStatus } from "./touch-id-text";
import { initUsageSwitch } from "./usage-switch";

/** Buttons stay disabled this long after a prompt appears, so a click meant for another window cannot land on "Allow". */
const CLICK_THROUGH_GUARD_MS = 800;

const TAINT_LABELS: Record<string, string> = {
    device: "output of an earlier action on this computer",
    files: "files attached to the chat",
    knowledge: "knowledge-base search results",
    mcp: "results from MCP / connector tools",
    web: "web pages or search results",
};

const $ = (id: string): HTMLElement => {
    const element = document.querySelector<HTMLElement>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

// Page-wide state, kept on one object so the functions below assign properties rather than module bindings.
const state: {
    countdownTimer?: ReturnType<typeof setInterval>;
    current: Prompt | null;
    expiryTimer?: ReturnType<typeof setInterval>;
    /** Gives the buttons of the prompt on show back (`guardClicks`). */
    guardTimer?: ReturnType<typeof setTimeout>;
    /** What each guidance switch's last failed save said, shown by that switch until it is saved or tried again. */
    guidanceErrors: GuidanceFailures;
    saves: Promise<void>;
    settings: SettingsView | null;
    terminalAvailable: boolean;
    /** Why a terminal on a server is not offered, or `null` when it is. */
    terminalServerReason: string | null;
    /** A save failed and the settings could not be read again: the switches may not show what is saved, until a read succeeds. */
    unverified: boolean;
} = {
    current: null,
    guidanceErrors: new GuidanceFailures(),
    saves: Promise.resolve(),
    settings: null,
    terminalAvailable: false,
    terminalServerReason: null,
    unverified: false,
};

/** Takes the settings the core answered with; they are what it holds now, so nothing is unverified any more. */
const adoptSettings = (view: SettingsView): void => {
    state.settings = view;
    state.unverified = false;
};

const setText = (id: string, text: string): void => {
    $(id).textContent = text;
};

const setHidden = (id: string, isHidden: boolean): void => {
    $(id).hidden = isHidden;
};

/** Holds the buttons of a prompt back for a moment, so a click that was meant for what was there before does not answer it. */
const guardClicks = (id: number): void => {
    const buttons = [$("deny"), $("once"), $("always"), $("prompt-touch-id")] as HTMLButtonElement[];

    for (const button of buttons) {
        button.disabled = true;
    }

    clearTimeout(state.guardTimer);
    state.guardTimer = setTimeout(() => {
        if (state.current?.id === id) {
            for (const button of buttons) {
                button.disabled = false;
            }
        }
    }, CLICK_THROUGH_GUARD_MS);
};

/**
 * Each hidden character is already spelled in `detail` and `input` (the core does it); the line says there are some, and the Allow
 * button carries it too, since a screen reader reads a button's description when it is reached.
 */
const showHiddenWarning = (isHidden: boolean): void => {
    setHidden("prompt-hidden", !isHidden);
    setText("prompt-hidden", UNSEEN_WARNING);
    describeWith($("once"), "prompt-hidden", isHidden);
};

/** The two texts of a prompt, each with its line for a text that is longer than its block. Made once: a prompt fills the same blocks as the last one. */
const promptBoxes: ScrollBox[] = [];

const initPromptBoxes = (): void => {
    for (const [id, label] of [
        ["prompt-detail", "What will happen"],
        ["prompt-input", "Exact input"],
    ] as const) {
        const box = scrollBox($(id), label, [$("once"), $("always"), $("prompt-touch-id")]);

        $(id).after(box.note);
        promptBoxes.push(box);
    }
};

const renderPrompt = (prompt: Prompt | null): void => {
    state.current = prompt;
    setHidden("prompt", !prompt);
    // A device approval takes the whole window; the pages come back when it is answered.
    setHidden("app", Boolean(prompt));
    setText("prompt-error", "");
    clearInterval(state.expiryTimer);

    if (prompt === null) {
        loadSettings();

        return;
    }

    const { body } = prompt;

    setHidden("prompt-warning", true);
    setHidden("prompt-hidden", true);
    $("prompt-detail").className = "";
    describeWith($("once"), "prompt-hidden", false);
    // Only a call has an exact input.
    setText("prompt-input", "");
    setHidden("prompt-sandbox", true);
    setHidden("prompt-input-box", true);
    setHidden("prompt-secret-box", true);
    setHidden("prompt-keep-box", true);
    setHidden("prompt-save-box", true);
    setHidden("prompt-touch-id", true);
    // Off for every question: a choice made for one command is not carried to the next.
    ($("prompt-keep") as HTMLInputElement).checked = false;
    ($("prompt-save") as HTMLInputElement).checked = false;
    setHidden("always", true);
    setHidden("once", false);
    setText("deny", "Decline");
    ($("prompt-secret") as HTMLInputElement).value = "";

    const identityLine = (identityFile: string | null): string =>
        identityFile === null ? "Login: your SSH agent and default keys" : `Login: only the key file ${identityFile}`;

    switch (body.kind) {
        case "hostConnect": {
            setText("prompt-heading", `Connect to ${body.user}@${body.address}?`);
            const installs
                = body.installVersion === null
                    ? ""
                    : ` Unless the server already has this exact build, Neore also copies its host program (neore-host ${body.installVersion}) into ~/.neore/host there, replacing a different build of that version.`;

            setText(
                "prompt-context",
                `A page in Neore asks this computer to open an SSH connection so it can add this server.${installs} Nothing is sent until you agree; if you did not just start adding a server, cancel.`,
            );
            setText("prompt-detail", `${body.user}@${body.address}:${String(body.port)}\n${identityLine(body.identityFile)}`);
            setText("once", "Connect");
            setText("deny", "Cancel");

            break;
        }
        case "hostKey": {
            setText("prompt-heading", `Trust ${body.host}?`);
            setText(
                "prompt-context",
                `This is the first connection to ${body.host}:${String(body.port)}. Compare the fingerprint with the one your server's administrator gave you. Neore remembers this key and refuses the server if it ever presents another.`,
            );
            setText("prompt-detail", `${body.keyType} key\n${body.fingerprint}\n${identityLine(body.identityFile)}`);
            setText("once", "Trust and connect");
            setText("deny", "Cancel");

            break;
        }
        case "hostKeyChanged": {
            setText("prompt-heading", `The key of ${body.host} changed`);
            setText(
                "prompt-context",
                `${body.host}:${String(body.port)} presented a key other than the one Neore pinned, so the connection was refused and nothing was sent. Someone may be intercepting the connection. If the server was reinstalled on purpose, forget its key in the server's settings and connect again.`,
            );
            setHidden("prompt-warning", false);
            setText("prompt-warning", "Do not continue unless you know why this key changed.");
            setText("prompt-detail", `Pinned:\n${body.pinned.join("\n")}\n\nPresented now:\n${body.presented.join("\n")}`);
            // Nothing to decide: closing it is the only button.
            setHidden("once", true);
            setText("deny", "Close");

            break;
        }
        case "hostPairing": {
            setText("prompt-heading", `Add the server “${body.name}”?`);
            setText(
                "prompt-context",
                "It becomes a device of your Neore account that this computer speaks for. Every action on it will still ask you here first, and the server never receives a secret of yours.",
            );
            setText("prompt-detail", `${body.user}@${body.address}:${String(body.port)}\n${identityLine(body.identityFile)}`);
            setText("once", "Add server");
            setText("deny", "Cancel");

            break;
        }
        case "pairing": {
            setText("prompt-heading", "Pair this computer?");
            // A new pairing replaces the stored one; say so when settings show one.
            const replaces = state.settings?.paired ? ` This replaces the current pairing (“${state.settings.accountLabel ?? "your account"}”).` : "";

            setText(
                "prompt-context",
                `The Neore account “${body.accountLabel}” wants to use this computer for agent tools.${replaces} Every action will still ask you here first, and you can unpair at any time.`,
            );
            setText("prompt-detail", "Nothing runs now. Pairing only lets the agent ASK. The browser panel starts empty: its tabs close, it is signed out everywhere and its recordings are deleted.");
            setText("once", "Pair");
            setText("deny", "Cancel");

            break;
        }
        case "passphrase": {
            setText("prompt-heading", `Key passphrase for ${body.host}`);
            setText("prompt-context", "ssh needs it to unlock your key. It goes to ssh and is stored nowhere.");
            setText("prompt-detail", body.prompt);
            setHidden("prompt-secret-box", false);
            setText("prompt-secret-label", "Passphrase");
            setText("once", "Unlock");
            setText("deny", "Cancel");

            break;
        }
        case "sudo": {
            setText("prompt-heading", `${body.agent} asks for your password`);
            setText(
                "prompt-context",
                "This agent wants to run the command below with full control of this computer. Your password stays on this computer: Neore's servers, the chat and the agent never get it. If you did not expect this, cancel: the command fails and the agent goes on.",
            );
            setHidden("prompt-warning", !body.refused);
            setText("prompt-warning", "sudo did not accept the last password.");
            setText("prompt-detail", sudoDetail(body));
            $("prompt-detail").className = "whole";
            setHidden("prompt-secret-box", false);
            setText("prompt-secret-label", "Your password on this computer");
            setHidden("prompt-keep-box", false);
            setHidden("prompt-save-box", body.touchId !== "save");
            setHidden("prompt-touch-id", body.touchId !== "release");
            setText("once", body.touchId === "release" ? "Allow with password" : "Allow");
            setText("deny", "Cancel");

            break;
        }
        default: {
            // The tool, the server and the chat's title are the agent's or the page's words: hidden characters in them are written out too.
            setText("prompt-heading", markUnseen(promptHeading(body.tool, body.host), { kind: "prose" }).plain);
            setText("prompt-context", markUnseen(promptOrigin(body.tool, body.threadTitle), { kind: "prose" }).plain);

            const taints = body.taintedBy.map((source) => TAINT_LABELS[source] ?? source);

            setHidden("prompt-warning", taints.length === 0);
            setText(
                "prompt-warning",
                `This request follows content from outside (${taints.join(", ")}). Text there can try to steer the agent — check exactly what will run before allowing it.`,
            );
            setText("prompt-detail", body.detail);

            showHiddenWarning(body.hiddenCharacters);

            const sandboxLine = body.sandbox?.note ?? "";

            setHidden("prompt-sandbox", !sandboxLine);
            $("prompt-sandbox").className = body.sandbox?.confined ? "muted" : "warning";
            setText("prompt-sandbox", sandboxLine);
            setHidden("prompt-input-box", false);
            setText("prompt-input", body.input);
            setText("once", "Allow once");
            setHidden("always", !body.allowAlways);
        }
    }

    for (const box of promptBoxes) {
        box.measure();
    }

    guardClicks(prompt.id);

    // The core drops an expired prompt without an event, so a queued one behind it would stay hidden. Ask once
    // at the deadline; if the core still holds the expired prompt, the next tick asks again, at most once a second.
    let asked = false;

    const tick = () => {
        const remaining = prompt.expiresAt - Date.now();

        if (remaining <= 0) {
            if (!asked) {
                asked = true;
                clearInterval(state.expiryTimer);
                refreshPrompt();
            }

            return;
        }

        setText("prompt-expiry", `Denied automatically in ${String(Math.round(remaining / 1000))} s.`);

        if (body.kind === "sudo") {
            leaveWithdrawn(prompt.id);
        }
    };

    tick();
    state.expiryTimer = setInterval(tick, 1000);
    // A long command stays at its beginning: its end is what the way to the field leads past.
    $(isSecretPrompt(body.kind) ? "prompt-secret" : "deny").focus({ preventScroll: body.kind === "sudo" });
};

const refreshPrompt = async (): Promise<void> => {
    renderPrompt(await globalThis.neoreDevice.promptCurrent());
};

/** The core takes the question for a `sudo` password back, without an event, when its agent or command ends. What is half typed for one that still waits stays. */
const leaveWithdrawn = async (id: number): Promise<void> => {
    const current = await globalThis.neoreDevice.promptCurrent();

    if (state.current?.id === id && current?.id !== id) {
        renderPrompt(current);
    }
};

const answer = async (value: "always" | "deny" | "once"): Promise<void> => {
    if (state.current === null) {
        return;
    }

    try {
        await globalThis.neoreDevice.promptAnswer(state.current.id, value);
    } catch (error) {
        setText("prompt-error", String(error));
    }

    await refreshPrompt();
};

/** A passphrase or `sudo` prompt is answered with the typed text, on a channel of its own; any other with a plain answer. */
const confirmPrompt = async (): Promise<void> => {
    if (state.current === null || !isSecretPrompt(state.current.body.kind)) {
        await answer("once");

        return;
    }

    const field = $("prompt-secret") as HTMLInputElement;
    const { id } = state.current;
    const typed = field.value;
    const keep = ($("prompt-keep") as HTMLInputElement).checked;
    const save = ($("prompt-save") as HTMLInputElement).checked;

    field.value = "";

    try {
        await globalThis.neoreDevice.promptSecret(id, typed, keep, save);
    } catch (error) {
        setText("prompt-error", String(error));
    }

    await refreshPrompt();
};

/**
 * Asks for a finger for the command on show. The question stays as it is meanwhile, with its field to type in; what the sensor says is
 * shown there, and only when that question still is.
 */
const useTouchId = async (): Promise<void> => {
    if (state.current === null) {
        return;
    }

    const { id } = state.current;
    let answered: TouchIdAnswer;

    setText("prompt-error", "");

    try {
        answered = await globalThis.neoreDevice.promptTouchId(id, ($("prompt-keep") as HTMLInputElement).checked);
    } catch (error) {
        answered = { again: true, answered: false, text: ipcMessage(error) };
    }

    if (answered.answered) {
        await refreshPrompt();
    } else if (state.current?.id === id) {
        setText("prompt-error", answered.text ?? "");
        setHidden("prompt-touch-id", !answered.again);
        $("prompt-secret").focus();
    }
};

$("deny").addEventListener("click", () => answer("deny"));
$("prompt-touch-id").addEventListener("click", () => useTouchId());
$("once").addEventListener("click", () => confirmPrompt());
confirmOnEnter($("prompt-secret"), { confirm: confirmPrompt, current: () => state.current, isHeld: () => $("once").hasAttribute("disabled") });
$("always").addEventListener("click", () => answer("always"));

// ─── Settings ───────────────────────────────────────────────────────────────

const status = (text: string): void => setText("settings-status", text);

const listItem = (label: string, action?: string, onAction?: () => void): HTMLLIElement => {
    const item = document.createElement("li");
    const text = document.createElement("span");

    text.textContent = label;
    item.append(text);

    if (action !== undefined && onAction !== undefined) {
        const button = document.createElement("button");

        button.type = "button";
        button.textContent = action;
        button.setAttribute("aria-label", `${action}: ${label}`);
        button.addEventListener("click", onAction);
        item.append(button);
    }

    return item;
};

/** Asked before account guidance is switched on: the agent can run commands and write files, so it could copy the text into one. */
const guidanceConfirmation = (where: string): string =>
    `Let Neore send your skills and project rule files to the coding agents on ${where}, beside your messages? Neore does not add them to your saved messages, but an agent may quote them in a reply that Neore saves, and a coding agent can run commands and write files there, so it could copy them into a file or a commit.`;

/** A server's guidance switch shows what its last save said, and, when the settings could not be read after it, a way to read them again. */
const showGuidanceFailure = (failure: HTMLElement, box: HTMLInputElement, failed: string | undefined): void => {
    failure.toggleAttribute("hidden", failed === undefined);
    failure.replaceChildren(failed === undefined ? "" : failureText(failed, state.unverified));

    if (failed === undefined) {
        return;
    }

    box.setAttribute("aria-describedby", failure.id);

    if (state.unverified) {
        failure.append(" ", button("Refresh", () => reconcileSettings()));
    }
};

/** After a failed save the controls show what the core holds: a switch the person flipped is not left looking saved. */
const reconcileSettings = async (): Promise<void> => {
    try {
        adoptSettings(await globalThis.neoreDevice.settingsGet());
    } catch {
        // The switches may not show what is saved (a withdrawal can fail after the core saved the change): say so beside the error.
        state.unverified = true;
    }

    renderSettings();
};

// Each change is built from the settings as they stand when its turn comes, so a quick second edit cannot overwrite the first.
const update = async (change: (latest: SettingsView) => Record<string, unknown>, guidanceKey?: string): Promise<void> => {
    const previous = state.saves;

    state.saves = (async () => {
        await previous;

        if (state.settings === null) {
            return;
        }

        // A guidance switch tried again no longer shows the error of the last try.
        if (guidanceKey !== undefined) {
            state.guidanceErrors.clear(guidanceKey);
        }

        try {
            adoptSettings(await globalThis.neoreDevice.settingsUpdate(change(state.settings)));
            status("Saved.");
            renderSettings();
        } catch (error) {
            status(String(error));

            if (guidanceKey !== undefined) {
                state.guidanceErrors.set(guidanceKey, String(error));
            }

            await reconcileSettings();
        }
    })();

    await state.saves;
};

const removeRoot = (root: string): Promise<void> =>
    update((latest) => {
        return { roots: latest.roots.filter((other) => other !== root) };
    });

const removeServer = (name: string): Promise<void> =>
    update((latest) => {
        return { mcpServers: latest.mcpServers.filter((other) => other.name !== name) };
    });

const removeRule = (rule: string): Promise<void> =>
    update((latest) => {
        return { allowRules: latest.allowRules.filter((other) => other !== rule) };
    });

/** The change to one server's folders or shell policy. */
const updateHost = (deviceId: string, change: Record<string, unknown>, confirmedUnder?: ConfirmedUnder): Promise<void> =>
    update(
        () => {
            return {
                host: { deviceId, ...change, ...confirmedUnder?.server !== undefined && { expectEpoch: confirmedUnder.server } },
                ...confirmedUnder !== undefined && { expectPairingEpoch: confirmedUnder.pairing },
            };
        },
        "acpContext" in change ? deviceId : undefined,
    );

const hostAction = async <T>(work: () => Promise<T>, done: string | ((result: T) => string)): Promise<void> => {
    status("Working…");

    try {
        const result = await work();

        status(typeof done === "string" ? done : done(result));
    } catch (error) {
        status(String(error));
    }

    adoptSettings(await globalThis.neoreDevice.settingsGet());
    renderSettings();
};

const button = (label: string, onClick: () => void, description?: string): HTMLButtonElement => {
    const element = document.createElement("button");

    element.type = "button";
    element.textContent = label;

    if (description !== undefined) {
        element.setAttribute("aria-label", `${label}: ${description}`);
    }

    element.addEventListener("click", onClick);

    return element;
};

/** What each server's connection said the last time the list was drawn, so only a change is announced. */
const lastLink = new Map<string, string>();

/** The cards are drawn anew on every change, so a screen reader hears a lost or restored connection through one live region. */
const announceLinkChanges = (hosts: HostView[]): void => {
    const changes: string[] = [];

    for (const host of hosts) {
        const link = host.connected ? "connected" : host.reconnect?.phase ?? "not connected";
        const before = lastLink.get(host.deviceId);

        lastLink.set(host.deviceId, link);

        if (before !== undefined && before !== link) {
            changes.push(`${host.name}: ${describeLink(host, Date.now())}`);
        }
    }

    if (changes.length > 0) {
        $("link-announcement").textContent = changes.join(". ");
    }
};

/** The lines of cards that are counting down to a reconnect; the timer runs only while one is on the page. */
const countdowns = new Map<HTMLElement, HostView>();

const stopCountdown = (): void => {
    clearInterval(state.countdownTimer);
    state.countdownTimer = undefined;
    countdowns.clear();
};

const whereOf = (host: HostView): string =>
    `${host.user}@${host.address}:${String(host.port)} — ${describeLink(host, Date.now())}${host.isRemoved === true ? ". Removed from your account on the web: its coding agents were stopped" : ""}`;

const watchCountdown = (where: HTMLElement, host: HostView): void => {
    countdowns.set(where, host);
    state.countdownTimer ??= setInterval(() => {
        for (const [line, view] of countdowns) {
            if (line.isConnected) {
                line.textContent = whereOf(view);
            } else {
                countdowns.delete(line);
            }
        }

        if (countdowns.size === 0) {
            stopCountdown();
        }
    }, 1000);
};

window.addEventListener("pagehide", stopCountdown);

const hostCard = (host: HostView): HTMLElement => {
    const card = document.createElement("section");
    const heading = document.createElement("h3");
    const where = document.createElement("p");
    const folders = document.createElement("ul");
    const typed = document.createElement("input");
    const label = document.createElement("label");
    const actions = document.createElement("div");
    const sandbox = document.createElement("label");
    const network = document.createElement("label");
    const sandboxBox = document.createElement("input");
    const networkBox = document.createElement("input");
    const forward = document.createElement("label");
    const forwardBox = document.createElement("input");
    const guidance = document.createElement("label");
    const guidanceBox = document.createElement("input");

    card.setAttribute("aria-label", host.name);
    heading.textContent = host.name;
    where.className = "muted";
    where.textContent = whereOf(host);

    // A server that is being reconnected can be stopped, or tried at once; one that gave up has a Retry.
    const phase = host.reconnect?.phase;
    const connect = (text: string): HTMLElement =>
        button(text, () => hostAction(() => globalThis.neoreDevice.hostConnect(host.deviceId), "Connected."), host.name);
    const stop = (text: string): HTMLElement =>
        button(text, () => hostAction(() => globalThis.neoreDevice.hostDisconnect(host.deviceId), "Disconnected."), host.name);
    const reconnecting = phase === "waiting" || phase === "connecting";

    if (phase === "waiting" && !host.connected) {
        watchCountdown(where, host);
    }

    let link: HTMLElement[] = [connect("Connect")];

    if (host.connected) {
        link = [stop("Disconnect")];
    } else {
        switch (phase) {
            case "connecting": {
                link = [stop("Stop reconnecting")];
                break;
            }
            case "gaveUp": {
                link = [connect("Retry"), stop("Dismiss")];
                break;
            }
            case "waiting": {
                link = [connect("Retry now"), stop("Stop reconnecting")];
                break;
            }
            default:
        }
    }

    actions.className = "row";
    actions.append(
        ...link,
        ...state.terminalAvailable && state.terminalServerReason === null
            ? [button("Terminal", () => hostAction(() => globalThis.neoreDevice.openHostTerminal(host.deviceId), "Terminal opened."), host.name)]
            : [],
        // Installing is refused while a session is open, so the button is for a disconnected server.
        ...reconnecting || host.connected
            ? []
            : [
                button(
                    "Install host software",
                    async () => {
                        if (
                            await globalThis.neoreDevice.confirm(`Copy neore-host into ~/.neore/host on ${host.address} and remove its other versions there?`)
                        ) {
                            await hostAction(
                                () => globalThis.neoreDevice.hostUpgrade(host.deviceId),
                                (done) =>
                                    done.alreadyCurrent ? `neore-host ${done.version} is already installed.` : `neore-host ${done.version} installed.`,
                            );
                        }
                    },
                    host.name,
                ),
            ],
        button(
            "Forget host key",
            async () => {
                if (
                    await globalThis.neoreDevice.confirm(
                        `Forget the pinned key of ${host.address}? The next connection asks to trust whatever key it presents.`,
                    )
                ) {
                    await hostAction(() => globalThis.neoreDevice.hostForgetKey(host.deviceId), "Key forgotten.");
                }
            },
            host.name,
        ),
        button("Copy diagnostics", () => hostAction(() => globalThis.neoreDevice.copyDiagnostics(host.deviceId), "Diagnostics copied."), host.name),
        // Over the connection that is up: a server that is not connected cannot be asked, and the person is told so.
        ...host.connected
            ? [
                button(
                    "Delete saved sessions",
                    async () => {
                        if (
                            await globalThis.neoreDevice.confirm(
                                `Delete EVERY saved session of Neore's own agent on ${host.name}, also those opened by another computer or another copy of Neore that uses the same account there? Conversations can no longer be picked up again from them.`,
                            )
                        ) {
                            await hostAction(
                                () => globalThis.neoreDevice.hostSavedSessionsForget(host.deviceId),
                                (removed) => deletedNote(removed, true),
                            );
                        }
                    },
                    host.name,
                ),
            ]
            : [],
        button(
            "Remove",
            async () => {
                if (
                    await globalThis.neoreDevice.confirm(
                        `Remove ${host.name} from this computer? The saved agent sessions this app opened there are deleted first when it is connected; a server that cannot be reached keeps them, and so do sessions another computer opened. Also remove it under Settings → Devices in the Neore app.`,
                    )
                ) {
                    await hostAction(() => globalThis.neoreDevice.hostRemove(host.deviceId), removalNote);
                }
            },
            host.name,
        ),
    );

    folders.replaceChildren(
        ...host.roots.length === 0
            ? [listItem("No shared folders: the agent cannot reach this server until you add one.")]
            : host.roots.map((root) => listItem(root, "Remove", () => updateHost(host.deviceId, { roots: host.roots.filter((other) => other !== root) }))),
    );

    typed.type = "text";
    typed.id = `host-root-${host.deviceId}`;
    typed.placeholder = "/path/on/the/server";
    typed.autocomplete = "off";
    typed.spellcheck = false;
    label.className = "sr-only";
    label.htmlFor = typed.id;
    label.textContent = `Folder on ${host.name}`;

    const addFolder = button("Add folder", async () => {
        const path = typed.value.trim();

        if (path) {
            await updateHost(host.deviceId, { roots: [...host.roots, path] });
        }
    });

    sandboxBox.type = "checkbox";
    sandboxBox.checked = host.requireShellSandbox;
    sandboxBox.addEventListener("change", async () => {
        if (
            !sandboxBox.checked
            && !await globalThis.neoreDevice.confirm(
                `Allow shell commands on ${host.name} to run WITHOUT a sandbox where it has none? They would run with full access to that server.`,
            )
        ) {
            sandboxBox.checked = true;

            return;
        }

        await updateHost(host.deviceId, { requireShellSandbox: sandboxBox.checked });
    });
    sandbox.className = "check";
    sandbox.append(sandboxBox, " Require sandbox for shell commands");

    networkBox.type = "checkbox";
    networkBox.checked = host.allowShellNetwork;
    networkBox.addEventListener("change", async () => {
        if (networkBox.checked && !await globalThis.neoreDevice.confirm(`Allow shell commands on ${host.name} to use the network?`)) {
            networkBox.checked = false;

            return;
        }

        await updateHost(host.deviceId, { allowShellNetwork: networkBox.checked });
    });
    network.className = "check";
    network.append(networkBox, " Allow network for shell commands");

    forwardBox.type = "checkbox";
    forwardBox.checked = host.forwardAgent;
    forwardBox.addEventListener("change", async () => {
        if (
            forwardBox.checked
            && !await globalThis.neoreDevice.confirm(
                `Let ${host.name} use your SSH agent? Anyone with root on that server could use your keys for as long as the connection is open.`,
            )
        ) {
            forwardBox.checked = false;

            return;
        }

        await updateHost(host.deviceId, { forwardAgent: forwardBox.checked });
    });
    forward.className = "check";
    forward.append(forwardBox, " Forward my SSH agent to this server (takes effect on the next connection)");

    guidanceBox.type = "checkbox";
    guidanceBox.id = `host-guidance-${host.deviceId}`;
    guidanceBox.checked = host.acpContext;
    guidanceBox.addEventListener("change", async () => {
        // Read before the person is asked: the core refuses the switch if the pairing changed, or this server was paired again, while the dialog was open.
        const confirmed = guidanceBox.checked ? confirmationEpochs(state.settings, host.deviceId) : undefined;

        if (guidanceBox.checked && (confirmed === undefined || !await globalThis.neoreDevice.confirm(guidanceConfirmation(host.name)))) {
            guidanceBox.checked = false;

            return;
        }

        await updateHost(host.deviceId, { acpContext: guidanceBox.checked }, confirmed);
    });
    guidance.className = "check touch";
    guidance.append(guidanceBox, " Let Neore send my skills and project rules to coding agents on this server");

    const guidanceFailure = document.createElement("p");

    guidanceFailure.className = "error";
    guidanceFailure.id = `host-guidance-error-${host.deviceId}`;
    showGuidanceFailure(guidanceFailure, guidanceBox, state.guidanceErrors.message(host.deviceId));

    const row = document.createElement("div");

    row.className = "row";
    row.append(label, typed, addFolder);

    const sharing = multiplexingNote(host.multiplexed);
    const sharingNote = document.createElement("p");

    sharingNote.className = "muted";
    sharingNote.textContent = sharing ?? "";
    sharingNote.hidden = sharing === null;

    const direct = routeText(host);
    const directNote = document.createElement("p");

    directNote.className = "muted";
    directNote.textContent = direct ?? "";
    directNote.hidden = direct === null;

    const routes = serverRoutes(host, { button, listItem, save: (alternates) => updateHost(host.deviceId, { alternates }) });

    card.append(heading, where, directNote, sharingNote, actions, routes, folders, row, sandbox, network, forward, guidance, guidanceFailure, serverAgentsSection(host, { button, listItem, run: hostAction, status }));

    if (state.terminalAvailable && state.terminalServerReason !== null) {
        const why = document.createElement("p");

        why.className = "muted";
        why.textContent = state.terminalServerReason;
        card.append(why);
    }

    if (host.sandboxDetail !== null) {
        const detail = document.createElement("p");

        detail.className = "muted";
        detail.textContent = `Sandbox on the server: ${host.sandboxDetail}`;
        card.append(detail);
    }

    return card;
};

const openTerminal = async (folder: string | null): Promise<void> => {
    try {
        await globalThis.neoreDevice.openTerminal(folder);
        status("");
    } catch (error) {
        status(String(error));
    }
};

const rootItem = (root: string, note?: string): HTMLLIElement => {
    const item = listItem(root, "Remove", () => removeRoot(root));

    if (note !== undefined) {
        const warning = document.createElement("small");

        warning.className = "muted";
        warning.textContent = note;
        item.append(warning);
    }

    if (state.terminalAvailable) {
        item.append(button("Terminal", () => openTerminal(root), root));
    }

    return item;
};

const isNetworkTier = (value: string): value is NetworkTier => Object.hasOwn(NETWORK_LABELS, value);

/** Asks before a tier that lets a program send data anywhere; the middle tier and Off need no confirmation. */
const confirmTier = async (tier: NetworkTier, subject: string): Promise<boolean> =>
    tier !== "on" || await globalThis.neoreDevice.confirm(`Allow ${subject} to use the network? An approved program could then send files or data to any server.`);

/** One option list for every tier select; "Common dependencies only" is disabled where this computer cannot enforce it. */
const tierSelectState = (select: HTMLSelectElement, view: SettingsView): void => {
    const option = [...select.options].find((candidate) => candidate.value === "dependencies");

    if (option !== undefined) {
        option.disabled = view.dependenciesUnavailable !== null;
        option.title = view.dependenciesUnavailable ?? "";
    }
};

/** A server in the list: its command, whether it runs sandboxed here and under which network tier, and its controls. */
const serverItem = (server: McpServer, serverStatus: McpServerStatus | undefined, view: SettingsView): HTMLLIElement => {
    const item = listItem(`${server.name}: ${[server.command, ...server.args].join(" ")}`, "Remove", () => removeServer(server.name));
    const line = document.createElement("span");
    const select = document.createElement("select");
    const selectId = `server-tier-${server.name.replaceAll(/[^\w-]/g, "_")}`;
    const label = document.createElement("label");

    for (const tier of ["dependencies", "off", "on"] as const) {
        const option = document.createElement("option");

        option.value = tier;
        option.textContent = NETWORK_LABELS[tier];
        select.append(option);
    }

    select.id = selectId;
    select.value = server.network;
    tierSelectState(select, view);
    select.addEventListener("change", async () => {
        const tier = select.value;

        if (!isNetworkTier(tier) || !await confirmTier(tier, `“${server.name}”`)) {
            select.value = server.network;

            return;
        }

        await update((latest) => {
            return { mcpServers: latest.mcpServers.map((other) => other.name === server.name ? { ...other, network: tier } : other) };
        });
    });
    label.htmlFor = selectId;
    label.textContent = "Network: ";

    // Not sandboxed, or sandboxed with its network open anyway, is a warning, not a footnote.
    line.className = serverNeedsAttention(serverStatus) ? "warning" : "muted";
    line.setAttribute("role", "status");
    line.textContent = serverSandboxText(serverStatus);

    item.append(document.createElement("br"), line);

    // Without a sandbox nothing enforces a tier: say so instead of showing one as if it were.
    if (!networkUnrestricted(serverStatus)) {
        item.append(label, select);
    }

    return item;
};

/** The switch that lets the person's other devices sign coding agents in on this computer, with the failure of its last save. */
const renderSignInRemote = (view: SettingsView): void => {
    const failed = state.guidanceErrors.message("sign-in-remote");

    ($("sign-in-remote") as HTMLInputElement).checked = view.acpRemoteSignIn;
    ($("sign-in-remote") as HTMLInputElement).disabled = false;
    setText("sign-in-remote-error", failed === undefined ? "" : failureText(failed, state.unverified));
    setHidden("sign-in-remote-error", failed === undefined);
    $("sign-in-remote").setAttribute("aria-describedby", failed === undefined ? "sign-in-remote-help" : "sign-in-remote-help sign-in-remote-error");
};

/** The switch that starts Neore's own agent with steering, with the failure of its last save. */
const renderSteering = (view: SettingsView): void => {
    const failed = state.guidanceErrors.message("steering");

    ($("steering") as HTMLInputElement).checked = view.agentSteering;
    ($("steering") as HTMLInputElement).disabled = false;
    setText("steering-error", failed === undefined ? "" : failureText(failed, state.unverified));
    setHidden("steering-error", failed === undefined);
    $("steering").setAttribute("aria-describedby", failed === undefined ? "steering-help" : "steering-help steering-error");
};

/** The switch for `sudo` passwords, with why it can do nothing here or what its last save said. */
const renderSudoSwitch = (view: SettingsView): void => {
    const sudoFailed = state.guidanceErrors.message("sudo-prompts");

    ($("sudo-prompts") as HTMLInputElement).checked = view.sudoPrompts;
    // On can always be switched off again, also where it can do nothing.
    ($("sudo-prompts") as HTMLInputElement).disabled = view.sudoUnavailable !== null && !view.sudoPrompts;
    setText("sudo-unavailable", view.sudoUnavailable ?? "");
    setHidden("sudo-unavailable", view.sudoUnavailable === null);
    setText("sudo-error", sudoFailed === undefined ? "" : failureText(sudoFailed, state.unverified));
    setHidden("sudo-error", sudoFailed === undefined);
    $("sudo-prompts").setAttribute(
        "aria-describedby",
        ["sudo-help", ...view.sudoUnavailable === null ? [] : ["sudo-unavailable"], ...sudoFailed === undefined ? [] : ["sudo-error"]].join(" "),
    );
};

/** The switch for the `sudo` password saved behind Touch ID, shown on a Mac only, with what is saved and the button that forgets it. */
const renderTouchIdSwitch = (view: SettingsView): void => {
    const touchId = view.sudoTouchId ?? null;
    const failed = state.guidanceErrors.message("sudo-touch-id");

    setHidden("sudo-touch-id-box", touchId === null);

    if (touchId === null) {
        return;
    }

    ($("sudo-touch-id") as HTMLInputElement).checked = touchId.allowed;
    // On can always be switched off again, also where it can do nothing.
    ($("sudo-touch-id") as HTMLInputElement).disabled = !touchId.allowed && (!view.sudoPrompts || touchId.unavailable !== null);
    setText("sudo-touch-id-status", touchIdStatus(touchId));
    setHidden("sudo-touch-id-forget", !touchId.saved);
    setText("sudo-touch-id-error", failed === undefined ? "" : failureText(failed, state.unverified));
    setHidden("sudo-touch-id-error", failed === undefined);
};

/** Off stops what comes next; what already runs is the person's to end. */
const offerToStopKeyTurns = async (): Promise<void> => {
    const running = state.settings?.keyTurns ?? 0;
    const [messages, run, them] = running === 1 ? ["message", "runs or waits", "it"] : ["messages", "run or wait", "them"];

    if (
        state.settings?.keyStarts === false
        && running > 0
        && (await globalThis.neoreDevice.confirm(`${String(running)} ${messages} from API keys still ${run} on this computer. Stop ${them} now?`))
    ) {
        await globalThis.neoreDevice.stopKeyTurns();
    }
};

/** The switches that let agents use what this app drives, or what is the person's. The core refuses one if the pairing changed while the question was open. */
const AGENT_SWITCHES = [
    {
        id: "browser-agents",
        question:
            "Let agents in your chats use the browser panel on this computer? You are asked before every action. What they read there goes to the model of that chat.",
        setting: "browserTools",
    },
    {
        id: "simulator-agents",
        question:
            "Let agents in your chats use the simulators and emulators on this computer? You are asked before every action. What they see there goes to the model of that chat.",
        setting: "simulatorTools",
    },
    {
        id: "ssh-agent",
        question:
            "Let coding agents on this computer use your SSH keys? Any command an agent runs can then use every key loaded in your SSH agent, to push or to log in to your servers, and Neore does not ask each time. The keys themselves cannot be copied. It applies to agents you start from now on.",
        setting: "acpSshAgent",
        withoutPairing: true,
    },
    {
        id: "agent-usage",
        question: SWITCH_QUESTION,
        setting: "agentUsage",
    },
    {
        afterOff: offerToStopKeyTurns,
        id: "key-starts",
        question:
            "Let your API keys start coding agents on this computer and write to your chats here? Whoever holds such a key decides what the agent is asked to do. Codex takes no message from a key. What an agent asks you is answered in this window only, but some commands that only read run without asking, and what its own settings let it do, it does without asking.",
        setting: "keyStarts",
    },
] as const;

const renderAgentSwitches = (view: SettingsView): void => {
    for (const { id, setting, ...rest } of AGENT_SWITCHES) {
        const failed = state.guidanceErrors.message(id);

        ($(id) as HTMLInputElement).checked = view[setting];
        // An agent this window starts needs no account, unlike the agents of the app's chats.
        ($(id) as HTMLInputElement).disabled = !view.paired && !("withoutPairing" in rest);

        if (!("withoutPairing" in rest)) {
            setHidden(`${id}-unpaired`, view.paired);
        }

        setText(`${id}-error`, failed === undefined ? "" : failureText(failed, state.unverified));
        setHidden(`${id}-error`, failed === undefined);
    }
};

/** A box that is agreed to in a question first. `changeOf` is what it saves; its failure is kept under `id`. */
const changeAfterQuestion = async (event: Event, { changeOf, id, question }: { changeOf: (allowed: boolean) => Record<string, unknown>; id: string; question: string }): Promise<void> => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (allowed && (confirmed === undefined || !(await globalThis.neoreDevice.confirm(question)))) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { ...changeOf(allowed), ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, id);
};

/** The state below the switch for what coding agents used. */
const renderAgentUsage = initAgentUsage();

const renderUsageSources = initUsageSources(async (source, event) => {
    await changeAfterQuestion(event, {
        changeOf: (allowed) => {
            return { agentUsageSources: { [source]: allowed } };
        },
        id: sourceBoxId(source),
        question: SOURCE_TEXT[source].question,
    });
});

const pairingText = (view: SettingsView): string => {
    if (!view.paired) {
        return "Not paired. Pair from Settings → Devices in the Neore app.";
    }

    const account = view.accountLabel ?? "your account";

    return view.isRemoved === true
        ? `This computer was removed from ${account} on the web. Its coding agents were stopped, and none starts here until you unpair it or pair it again.`
        : `Paired with ${account}.`;
};

const NETWORK_NOTES: Record<SettingsView["shellNetwork"], string> = { dependencies: "common dependencies only", off: "no network", on: "network on" };

const counted = (count: number, one: string, many: string): string => `${String(count)} ${count === 1 ? one : many}`;

/** The list of pages says what is set on each. */
const notePages = (): void => {
    if (state.settings === null) {
        return;
    }

    const { hosts, mcpServers, roots, sandboxUnavailable, shellNetwork } = state.settings;
    const { all, on } = switchesOn("permissions");
    const sandbox = sandboxUnavailable === null ? NETWORK_NOTES[shellNetwork] : "no sandbox here";
    const servers = [...hosts.length === 0 ? [] : [`${String(hosts.length)} over SSH`], ...mcpServers.length === 0 ? [] : [`${String(mcpServers.length)} local`]];

    setPageNote("folders", `${roots.length === 0 ? "No shared folder" : counted(roots.length, "shared folder", "shared folders")}, ${sandbox}`);
    setPageNote("permissions", `${String(on)} of ${String(all)} on`);
    setPageNote("servers", servers.length === 0 ? "None yet" : servers.join(", "));
};

const renderSettings = (): void => {
    if (state.settings === null) {
        return;
    }

    const view = state.settings;
    // The cards are drawn again on every change: a keyboard user who saved a switch must land on its replacement.
    const focused = document.activeElement?.id;

    setText("storage-note", view.storageNote ?? "");
    setHidden("storage-note", view.storageNote === null);
    setHidden("go-on-without", view.canGoOnWithout !== true);
    setText("pairing", pairingText(view));
    setHidden("pairing", view.settingsUnread);
    setHidden("unpair", !view.paired);

    ($("require-sandbox") as HTMLInputElement).checked = view.requireShellSandbox;
    ($("acp-context") as HTMLInputElement).checked = view.acpContext;

    const guidanceFailed = state.guidanceErrors.message("computer");

    setText("guidance-error", guidanceFailed === undefined ? "" : failureText(guidanceFailed, state.unverified));
    setHidden("guidance-error", guidanceFailed === undefined);
    setHidden("guidance-refresh", guidanceFailed === undefined || !state.unverified);
    ($("acp-context") as HTMLInputElement).disabled = false;
    $("acp-context").setAttribute("aria-describedby", guidanceFailed === undefined ? "guidance-help" : "guidance-help guidance-error");

    const importFailed = state.guidanceErrors.message("mcp-import");

    ($("mcp-import") as HTMLInputElement).checked = view.mcpImport;
    ($("mcp-import") as HTMLInputElement).disabled = false;
    setText("mcp-import-error", importFailed === undefined ? "" : failureText(importFailed, state.unverified));
    setHidden("mcp-import-error", importFailed === undefined);
    $("mcp-import").setAttribute("aria-describedby", importFailed === undefined ? "mcp-import-help" : "mcp-import-help mcp-import-error");
    renderSignInRemote(view);
    renderSteering(view);

    renderSudoSwitch(view);
    renderTouchIdSwitch(view);
    renderAgentSwitches(view);
    renderUsageSources({
        failureOf: (source) => {
            const failed = state.guidanceErrors.message(sourceBoxId(source));

            return failed === undefined ? undefined : failureText(failed, state.unverified);
        },
        isOn: view.agentUsage,
        ticked: view.agentUsageSources,
    });
    void renderAgentUsage();

    const shellNetwork = $("shell-network") as HTMLSelectElement;

    tierSelectState(shellNetwork, view);
    shellNetwork.value = view.shellNetwork;

    const network = {
        dependencies: "limited to common package registries and source hosts",
        off: "blocked where the sandbox can enforce it (macOS and Linux). Windows does not restrict it",
        on: "allowed",
    }[view.shellNetwork];
    const unsandboxed = view.requireShellSandbox ? "Shell commands and local MCP servers are refused." : "Shell commands and local MCP servers run with your full access.";
    const dependencies = view.dependenciesUnavailable === null ? "" : ` “Common dependencies only” is not available on this computer: ${view.dependenciesUnavailable}.`;

    setText(
        "sandbox-status",
        view.sandboxUnavailable === null
            ? `Shell commands can change files only in the shared folders. See the sandbox note in each approval for what else they can reach. Network access for shell commands is ${network}.${dependencies}`
            : `Not available on this computer: ${view.sandboxUnavailable}. ${unsandboxed}`,
    );

    const none = document.createElement("p");

    none.className = "muted";
    none.textContent = "None.";
    $("hosts").replaceChildren(...view.hosts.length === 0 ? [none] : view.hosts.map((host) => hostCard(host)));
    announceLinkChanges(view.hosts);
    $("roots").replaceChildren(...view.roots.map((root) => rootItem(root, noteForRoot(view.rootNotes, root))));
    $("servers").replaceChildren(
        ...view.mcpServers.map((server, index) => serverItem(server, view.mcpStatus[index], view)),
    );

    const newServerNetwork = $("server-network") as HTMLSelectElement;

    tierSelectState(newServerNetwork, view);

    // A disabled option stays selected: where the middle tier cannot be enforced, a new server must not default to it.
    if (isNetworkTier(newServerNetwork.value) && !tierAvailable(newServerNetwork.value, view)) {
        newServerNetwork.value = defaultServerTier(view);
    }

    $("rules").replaceChildren(
        ...view.allowRules.length === 0
            ? [listItem("None — every action asks.")]
            : view.allowRules.map((rule) => listItem(rule, "Remove", () => removeRule(rule))),
    );
    setText("audit-path", `Full log: ${view.auditPath}`);
    renderFilesHosts();
    notePages();

    // Only when the redraw took the focus away and nothing else has it since.
    if (focused !== undefined && focused !== "" && (document.activeElement === document.body || document.activeElement === null)) {
        document.querySelector<HTMLElement>(`#${CSS.escape(focused)}`)?.focus();
    }
};

const loadAudit = async (): Promise<void> => {
    const lines = await globalThis.neoreDevice.auditTail();

    $("audit").replaceChildren(
        ...lines.slice(0, 30).map((line) => {
            try {
                const entry = JSON.parse(line) as { at: number; decision: string; status: string; tool: string };

                return listItem(`${new Date(entry.at).toLocaleString()} — ${entry.tool} — ${entry.decision} / ${entry.status}`);
            } catch {
                return listItem(line);
            }
        }),
    );
};

const loadTerminalAvailability = async (): Promise<void> => {
    const availability = await globalThis.neoreDevice.terminalAvailability();

    state.terminalAvailable = availability.available;
    setHidden("open-terminal", !availability.available);
    setHidden("terminal-status", availability.available);
    setText("terminal-status", availability.available ? "" : availability.reason);

    const server = await globalThis.neoreDevice.terminalSshAvailability();

    state.terminalServerReason = server.available ? null : server.reason;
};

// ─── Files on a server ──────────────────────────────────────────────────────

/** Where the file tree is: a server and one of its folders, or `null` for the list of its shared folders. */
const files: { folder: string | null; next: string | null; preview: number; request: number; roots: string } = {
    folder: null,
    next: null,
    preview: 0,
    request: 0,
    roots: "",
};

const filesHost = (): HostView | undefined => state.settings?.hosts.find((host) => host.deviceId === ($("files-host") as HTMLSelectElement).value);

/** The server the tree shows and the folders it shares: what a redraw compares to tell the tree is stale. */
const filesKey = (): string => JSON.stringify([($("files-host") as HTMLSelectElement).value, filesHost()?.roots ?? []]);

const TRAILING_SLASH = /\/$/u;

const joinPath = (folder: string, name: string): string => `${folder.replace(TRAILING_SLASH, "")}/${name}`;

const renderFilesHosts = (): void => {
    const select = $("files-host") as HTMLSelectElement;
    const hosts = (state.settings?.hosts ?? []).filter((host) => host.connected);
    const kept = select.value;

    select.replaceChildren(
        ...hosts.map((host) => {
            const option = document.createElement("option");

            option.value = host.deviceId;
            option.textContent = host.name;

            return option;
        }),
    );

    const current = hosts.find((host) => host.deviceId === kept);

    if (current !== undefined) {
        select.value = kept;
    }

    const key = filesKey();

    // A folder opened under shared folders that have since changed may no longer be shared: back to the list.
    if (current === undefined || key !== files.roots) {
        showFolder(null);
    }

    files.roots = key;

    select.disabled = hosts.length === 0;
    setHidden("files-tree", hosts.length === 0);
    setText("files-path", hosts.length === 0 ? "Connect a server to browse it." : files.folder ?? "Shared folders");
};

const fileRow = (label: string, onOpen?: () => void): HTMLLIElement => {
    const item = document.createElement("li");

    if (onOpen === undefined) {
        item.textContent = label;
    } else {
        item.append(button(label, onOpen));
    }

    return item;
};

const entryRow = (host: HostView, folder: string, entry: FileEntry): HTMLLIElement => {
    const path = joinPath(folder, entry.name);

    if (entry.type === "dir") {
        return fileRow(`${entry.name}/`, () => showFolder(path));
    }

    if (entry.type === "file") {
        return fileRow(`${entry.name} (${String(entry.size)} bytes)`, async () => {
            const preview = $("files-preview");

            files.preview += 1;

            const request = files.preview;

            try {
                const read = await globalThis.neoreDevice.hostFileRead(host.deviceId, path);

                // A slow read must not land in a folder or server the person has since moved to.
                if (request !== files.preview || files.folder !== folder || filesHost()?.deviceId !== host.deviceId) {
                    return;
                }

                preview.textContent = read.text;
                preview.hidden = false;
            } catch (error) {
                status(String(error));
            }
        });
    }

    // A link or a special file is named and not opened: what it points at is the server's word.
    return fileRow(`${entry.name} (${entry.type})`);
};

/** Loads the next page of the current folder, or the first when `reset`. A slower, older answer is dropped. */
const loadFiles = async (reset: boolean): Promise<void> => {
    const host = filesHost();
    const { folder } = files;

    if (host === undefined || folder === null) {
        return;
    }

    files.request += 1;

    const { request } = files;

    try {
        const page = await globalThis.neoreDevice.hostFilesList(host.deviceId, folder, reset ? undefined : files.next ?? undefined);

        if (request !== files.request) {
            return;
        }

        const rows = page.entries.map((entry) => entryRow(host, folder, entry));

        if (reset) {
            setText("files-path", `${page.host}: ${page.path}`);
            $("files-list").replaceChildren(...rows);
        } else {
            $("files-list").append(...rows);
        }

        files.next = page.next;
        setHidden("files-more", page.next === null);
        status(page.truncated ? "This folder is larger than the server reads; the list is cut." : "");
    } catch (error) {
        if (request === files.request) {
            status(String(error));

            // The folder itself is above the shared folders, or gone: back to the list of shared folders. A later
            // page that failed keeps the list so far, and "Load more" tries it again.
            if (reset) {
                showFolder(null);
            }
        }
    }
};

const showFolder = (folder: string | null): void => {
    const host = filesHost();

    files.folder = folder;
    files.next = null;
    files.request += 1;
    setHidden("files-preview", true);
    setHidden("files-more", true);
    ($("files-up") as HTMLButtonElement).disabled = folder === null;
    ($("files-download") as HTMLButtonElement).disabled = folder === null;

    if (folder === null) {
        setText("files-path", host === undefined ? "Connect a server to browse it." : "Shared folders");
        $("files-list").replaceChildren(...(host?.roots ?? []).map((root) => fileRow(root, () => showFolder(root))));

        return;
    }

    loadFiles(true);
};

$("files-host").addEventListener("change", () => {
    files.roots = filesKey();
    showFolder(null);
});
$("files-more").addEventListener("click", () => loadFiles(false));
$("files-up").addEventListener("click", () => {
    const { folder } = files;
    const slash = folder?.lastIndexOf("/") ?? -1;

    // A shared folder is the top: above it the server would only answer that it is outside them.
    showFolder(folder === null || slash <= 0 || filesHost()?.roots.includes(folder) === true ? null : folder.slice(0, slash));
});
$("files-download").addEventListener("click", async () => {
    const host = filesHost();

    if (host === undefined || files.folder === null) {
        return;
    }

    status("Downloading…");

    try {
        const done = await globalThis.neoreDevice.hostDownload(host.deviceId, files.folder);
        const skipped = done !== null && done.skipped > 0 ? ` ${String(done.skipped)} links or special files were left out.` : "";
        const missing = done !== null && done.unreadable > 0 ? ` ${String(done.unreadable)} files or folders could not be read and are missing.` : "";
        const left = `${skipped}${missing}`;

        status(done === null ? "" : `Saved ${String(done.files)} files (${String(done.bytes)} bytes) from ${done.host}.${left}`);
    } catch (error) {
        status(String(error));
    }
});

const loadSettings = async (): Promise<void> => {
    await loadTerminalAvailability();
    adoptSettings(await globalThis.neoreDevice.settingsGet());
    renderSettings();
    await loadAudit();
};

const addRoot = async (path: string): Promise<void> => {
    const trimmed = path.trim();

    if (trimmed) {
        await update((latest) => {
            return { roots: [...latest.roots, trimmed] };
        });
    }
};

$("pick-root").addEventListener("click", async () => {
    const folder = await globalThis.neoreDevice.pickFolder();

    if (folder) {
        await addRoot(folder);
    }
});

$("open-terminal").addEventListener("click", () => openTerminal(null));

$("add-root").addEventListener("click", async () => {
    const field = $("typed-root") as HTMLInputElement;

    await addRoot(field.value);
    field.value = "";
});

$("require-sandbox").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const required = checkbox.checked;

    if (
        !required
        && !await globalThis.neoreDevice.confirm(
            "Allow shell commands to run WITHOUT a sandbox where this computer has none? They would run with your full access.",
        )
    ) {
        checkbox.checked = true;

        return;
    }

    await update(() => {
        return { requireShellSandbox: required };
    });
});

$("acp-context").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    // Read before the person is asked: the core refuses the switch if the pairing changed while the dialog was open. With none to read, no dialog.
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (allowed && (confirmed === undefined || !await globalThis.neoreDevice.confirm(guidanceConfirmation("this computer")))) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { acpContext: allowed, ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, "computer");
});

$("guidance-refresh").addEventListener("click", reconcileSettings);

$("mcp-import").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    // Read before the person is asked: the core refuses the switch if the pairing changed while the dialog was open.
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (
        allowed
        && (confirmed === undefined
            || !(await globalThis.neoreDevice.confirm(
                "Let the Neore app ask this computer which MCP servers your other coding agents have set up? Each time, a dialog names the files before any is opened, and you tick the servers in this window. Only a server's name and public address are sent to the app, never a header, a token or a variable.",
            )))
    ) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { mcpImport: allowed, ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, "mcp-import");
});

$("sign-in-remote").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    // Read before the person is asked: the core refuses the switch if the pairing changed while the dialog was open.
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (
        allowed
        && (confirmed === undefined
            || !(await globalThis.neoreDevice.confirm(
                "Let your other devices sign in coding agents on this computer? They can start a sign-in that you finish on that device with a link, cancel it and sign an agent out. They never see a token or a login, and a login that needs a pasted code is finished only here.",
            )))
    ) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { acpRemoteSignIn: allowed, ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, "sign-in-remote");
});

$("steering").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    // Read before the person is asked: the core refuses the switch if the pairing changed while the dialog was open.
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (
        allowed
        && (confirmed === undefined
            || !(await globalThis.neoreDevice.confirm(
                "Start Neore's own agent with steering? The web app's \"Add to this turn\" button on a running coding-agent thread then adds your message to what the agent is doing, at its next step. Messages typed anywhere else still wait for the turn to end. It is an experiment; the agent's permissions and the questions it asks you do not change.",
            )))
    ) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { agentSteering: allowed, ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, "steering");
});

$("sudo-prompts").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    // Read before the person is asked: the core refuses the switch if the pairing changed while the dialog was open.
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (
        allowed
        && (confirmed === undefined
            || !(await globalThis.neoreDevice.confirm(
                "Let coding agents on this computer ask for your administrator password? A command you give it to runs with full control of this computer. You are asked in this window every time, unless you choose there to let one chat use it again.",
            )))
    ) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { sudoPrompts: allowed, ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, "sudo-prompts");
});

$("sudo-touch-id").addEventListener("change", async (event) => {
    const checkbox = event.target as HTMLInputElement;
    const allowed = checkbox.checked;
    // Read before the person is asked: the core refuses the switch if the pairing changed while the dialog was open.
    const confirmed = allowed ? confirmationEpochs(state.settings) : undefined;

    if (
        allowed
        && (confirmed === undefined
            || !(await globalThis.neoreDevice.confirm(
                "Let Neore save your password for sudo on this Mac? Nothing is saved until you type it for a command and tick the box there. It is then kept encrypted in this Mac's keychain, and anyone whose fingerprint is set up on this Mac can use it for a command that Neore shows.",
            )))
    ) {
        checkbox.checked = false;

        return;
    }

    await update(() => {
        return { sudoTouchId: allowed, ...confirmed !== undefined && { expectPairingEpoch: confirmed.pairing } };
    }, "sudo-touch-id");
});
$("sudo-touch-id-forget").addEventListener("click", () =>
    update(() => {
        return { forgetSudoPassword: true };
    }, "sudo-touch-id"),
);

for (const { id, question, setting, ...rest } of AGENT_SWITCHES) {
    $(id).addEventListener("change", async (event) => {
        // Read first: a question that is declined unticks the box too.
        const isTakenOff = !(event.target as HTMLInputElement).checked;

        await changeAfterQuestion(event, {
            changeOf: (allowed) => {
                return { [setting]: allowed };
            },
            id,
            question,
        });

        if (isTakenOff && "afterOff" in rest) {
            await rest.afterOff();
        }
    });
}

$("open-simulators").addEventListener("click", async () => {
    setText("simulators-error", "");

    try {
        await globalThis.neoreDevice.openSimulators();
    } catch (error) {
        setText("simulators-error", ipcMessage(error));
    }
});

$("shell-network").addEventListener("change", async (event) => {
    const select = event.target as HTMLSelectElement;
    const tier = select.value;

    if (!isNetworkTier(tier) || !await confirmTier(tier, "shell commands")) {
        select.value = state.settings?.shellNetwork ?? "off";

        return;
    }

    await update(() => {
        return { shellNetwork: tier };
    });
});

$("go-on-without").addEventListener("click", () => {
    hostAction(() => globalThis.neoreDevice.filesGoOnWithout(), (said) => said);
});

$("copy-diagnostics").addEventListener("click", () => {
    hostAction(() => globalThis.neoreDevice.copyDiagnostics(), "Diagnostics copied.");
});

$("unpair").addEventListener("click", async () => {
    if (await globalThis.neoreDevice.confirm(
            "Unpair this computer? The agent will no longer be able to ask for anything here. The saved agent sessions this app opened, on this computer and on the servers it can reach, are deleted. The browser panel is signed out everywhere and its recordings are deleted. Unpairing from the Neore app on the web deletes none of this.",
        )) {
        await update(() => {
            return { unpair: true };
        });
    }
});

$("server-form").addEventListener("submit", async (event) => {
    event.preventDefault();

    const field = (id: string) => ($(id) as HTMLInputElement | HTMLTextAreaElement).value;
    const name = field("server-name").trim();
    const command = field("server-command").trim();

    if (!name || !command || state.settings === null) {
        status("A name and a command are required.");

        return;
    }

    const args = field("server-args")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

    const tier = field("server-network");

    if (!isNetworkTier(tier)) {
        status("Choose a network setting.");

        return;
    }

    if (!tierAvailable(tier, state.settings)) {
        status(`“${NETWORK_LABELS[tier]}” is not available on this computer.`);

        return;
    }

    // The exact command line, and the network it gets, confirmed once more: it will run as you, in the sandbox
    // if this computer has one.
    if (!await globalThis.neoreDevice.confirm(
        `Add “${name}”? This computer will run:\n\n${[command, ...args].join(" ")}\n\nNetwork: ${NETWORK_LABELS[tier]}.${tier === "on" ? " It can send files or data to any server." : ""}`,
    )) {
        return;
    }

    const env = Object.fromEntries(
        field("server-env")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.includes("="))
            .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );

    await update((latest) => {
        return { mcpServers: [...latest.mcpServers, { args, command, env, name, network: tier }] };
    });
    (event.target as HTMLFormElement).reset();

    // `reset()` restores the markup's choice, the middle tier, which this computer may not be able to enforce.
    if (state.settings !== null) {
        ($("server-network") as HTMLSelectElement).value = defaultServerTier(state.settings);
    }
});

// A link that drops or comes back while this window stays open: show the Retry / Stop reconnecting it now needs.
const refresh = { latest: 0 };

globalThis.neoreDevice.onChanged(async () => {
    refresh.latest += 1;

    const mine = refresh.latest;
    const settings = await globalThis.neoreDevice.settingsGet();

    // Overlapping notices can answer out of order; only the newest read may redraw.
    if (mine !== refresh.latest) {
        return;
    }

    adoptSettings(settings);

    // The redraw rebuilds every server card; carry over a folder path that is half typed there, and the caret in it.
    const values = [...document.querySelectorAll<HTMLInputElement>("input[id^='host-root-']")]
        .filter((input) => input.value !== "")
        .map((input) => [input.id, input.value] as const);
    const active = document.activeElement instanceof HTMLInputElement && document.activeElement.id.startsWith("host-root-") ? document.activeElement : null;
    const focused = active === null ? null : { end: active.selectionEnd, id: active.id, start: active.selectionStart };
    const pressed
        = document.activeElement instanceof HTMLButtonElement && document.activeElement.closest("section[aria-label]") !== null ? document.activeElement : null;
    const pressedKey
        = pressed === null
            ? null
            : { card: pressed.closest("section[aria-label]")?.getAttribute("aria-label"), label: pressed.getAttribute("aria-label") ?? pressed.textContent };

    renderSettings();

    if (pressedKey !== null) {
        const again = [...document.querySelectorAll<HTMLButtonElement>("section[aria-label] button")].find(
            (candidate) =>
                candidate.closest("section[aria-label]")?.getAttribute("aria-label") === pressedKey.card
                && (candidate.getAttribute("aria-label") ?? candidate.textContent) === pressedKey.label,
        );

        again?.focus();
    }

    for (const [id, value] of values) {
        const input = document.querySelector(`[id="${CSS.escape(id)}"]`);

        if (input instanceof HTMLInputElement) {
            input.value = value;
        }
    }

    const input = focused === null ? null : document.querySelector(`[id="${CSS.escape(focused.id)}"]`);

    if (focused !== null && input instanceof HTMLInputElement) {
        input.focus();
        input.setSelectionRange(focused.start, focused.end);
    }
});
initPromptBoxes();
initPages();
globalThis.neoreDevice.onPromptQueued(() => refreshPrompt());
// The dialog for a finger takes the focus and gives it back: what is typed, ticked and said for the question that is still there stays.
window.addEventListener("focus", async () => {
    const current = await globalThis.neoreDevice.promptCurrent();

    if (current !== null && current.id === state.current?.id) {
        guardClicks(current.id);
    } else {
        renderPrompt(current);
    }
});
// eslint-disable-next-line unicorn/prefer-top-level-await -- the page builds as an IIFE, where top-level await does not parse
refreshPrompt();
initAcp();
initMcpImport();
initLoadCard();
initMcpCommands();
initBrowser(notePages);
initPreviewDirect();
initUsageSwitch();
initLidSwitch();
initInference();
