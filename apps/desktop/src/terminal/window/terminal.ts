/**
 * The LOCAL terminal window's page: an xterm.js view over one shell. It reaches the main process only
 * through `window.neoreTerminal`. Bundled as a classic script (`terminal.js`).
 *
 * Shell output is written to the view as text and never rendered as HTML.
 */
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";

import { OSC_OPEN_PAGE, parsePageAddress, parsePageRequest } from "../page-request";
import { SCROLLBACK_LINES } from "../scrollback";
import { MAX_COPY_CHARS, MAX_INPUT_CHARS } from "../validate";
import type { TerminalExit } from "./api";
import { createCopyPrompt } from "./copy-prompt";
import { createFindBar } from "./find-bar";
import { createInputHold } from "./input-hold";
import { parseOsc52 } from "./osc52";
import { createPagePrompt } from "./page-prompt";

const OSC_SET_CLIPBOARD = 52;

const $ = (id: string): HTMLElement => {
    const element = document.querySelector<HTMLElement>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

// eslint-disable-next-line n/no-unsupported-features/node-builtins -- a browser page, not Node
const isMac = navigator.userAgent.includes("Mac");
const api = globalThis.neoreTerminal;

/** A command the page does not wait on: its failure (the shell just ended, say) changes nothing the user can act on. */
const quietly = async (work: Promise<unknown>): Promise<void> => {
    try {
        await work;
    } catch {
        // Nothing to do.
    }
};

const LINK_KEY = isMac ? "⌘" : "Ctrl";

/** Set once the view exists: opens the address of a link the person clicked. */
const links: { open: (address: string) => void } = { open: () => {} };

/** A plain click selects text, as in every terminal, so a link takes the key as well. */
const activateLink = (event: MouseEvent, address: string): void => {
    if (isMac ? event.metaKey : event.ctrlKey) {
        links.open(address);
    }
};

const MAX_SHOWN = 300;
const shorten = (address: string): string => (address.length > MAX_SHOWN ? `${address.slice(0, MAX_SHOWN)}…` : address);

/**
 * Says where a link goes, in the form that will be opened: a program can print a link whose text is another address (OSC 8), or one that only looks like
 * another in its own letters.
 */
const describeLink = (address?: string): void => {
    const url = parsePageAddress(address);

    if (address === undefined) {
        $("terminal").title = "";
    } else if (url === undefined) {
        $("terminal").title = "Not a web page";
    } else {
        $("terminal").title = `${shorten(url.href)}\n${LINK_KEY}+click to open`;
    }
};

const createView = (): { fit: FitAddon; search: SearchAddon; term: Terminal } => {
    const term = new Terminal({
        allowProposedApi: false,
        cursorBlink: true,
        fontFamily: "ui-monospace, \"SF Mono\", Menlo, Consolas, \"DejaVu Sans Mono\", monospace",
        fontSize: 13,
        linkHandler: {
            activate: (event, address) => activateLink(event, address),
            hover: (_event, address) => describeLink(address),
            leave: () => describeLink(),
        },
        scrollback: SCROLLBACK_LINES,
        theme: { background: "#1e1e1e", foreground: "#f2f2f2" },
    });
    const fit = new FitAddon();
    const search = new SearchAddon();

    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon(activateLink, { hover: (_event, address) => describeLink(address), leave: () => describeLink() }));
    term.open($("terminal"));
    fit.fit();

    return { fit, search, term };
};

const { fit, search, term } = createView();
// Page-wide state, kept on one object so the functions below assign properties rather than module bindings.
// `generation` names the shell the page is on, so a reply that outlives its shell can be told apart; `ended` is
// set when the current one has already exited, which can happen before its start request is answered.
const state: { ended: boolean; generation: number; notice?: ReturnType<typeof setTimeout>; running: boolean; starting: boolean } = {
    ended: false,
    generation: 0,
    running: false,
    starting: false,
};

const NOTICE_MS = 5000;
const ASK_MS = 20_000;
const showNotice = (text: string): void => {
    const notice = $("notice");

    $("notice-text").textContent = text;
    notice.hidden = false;
    clearTimeout(state.notice);
    state.notice = setTimeout(() => {
        notice.hidden = true;
    }, NOTICE_MS);
};

/** The question has its own row, so no notice (a remote program can raise one itself) can hide it. */
const copyPrompt = createCopyPrompt({
    hide: () => {
        $("allow").hidden = true;
    },
    lapseMs: ASK_MS,
    show: () => {
        // Text set as the row appears is what makes the polite live region announce it, as the notice does.
        $("allow-text").textContent = "This session asked to copy to the clipboard.";
        $("allow").hidden = false;
    },
    write: (text) => quietly(api.programCopy(text)),
});

const PAGE_ASK_MS = 60_000;
const PAGE_SETTLE_MS = 500;

const openPage = async (address: string): Promise<void> => {
    try {
        const refusal = await api.openPage(address);

        if (refusal !== undefined) {
            showNotice(refusal);
        }
    } catch {
        showNotice("The page could not be opened.");
    }
};

links.open = openPage;

/** A program that wants a browser. It has a row of its own, like the clipboard's question. */
const pagePrompt = createPagePrompt({
    hide: () => {
        $("page").hidden = true;
    },
    lapseMs: PAGE_ASK_MS,
    now: () => performance.now(),
    open: openPage,
    settleMs: PAGE_SETTLE_MS,
    show: (address) => {
        // The site first and by itself: what follows it can be long, and look like another one.
        $("page-host").textContent = new URL(address).host;
        $("page-address").textContent = shorten(address);
        $("page").hidden = false;
    },
});

const pasteFromClipboard = async (): Promise<void> => {
    const { generation } = state;
    const text = await api.paste();

    // The shell the user pasted into is gone; its text does not belong in the next one.
    if (generation !== state.generation) {
        return;
    }

    if (text.length > MAX_INPUT_CHARS) {
        // The main process refuses a write this large; saying so beats a paste that does nothing.
        showNotice("The text on the clipboard is over 1 MiB, so it was not pasted.");
    } else if (text.length > 0) {
        term.paste(text);
    }
};

const findInput = $("find-text") as HTMLInputElement;
const findCase = $("find-case") as HTMLInputElement;

/** Find in the buffer. The text stays in the input: it is never stored, sent to the main process or logged. */
const findBar = createFindBar(
    {
        clear: () => {
            search.clearDecorations();
            term.clearSelection();
        },
        next: (text, options) => search.findNext(text, options),
        previous: (text, options) => search.findPrevious(text, options),
    },
    {
        clearInput: () => {
            findInput.value = "";
        },
        focusInput: () => {
            findInput.focus();
            findInput.select();
        },
        focusTerminal: () => term.focus(),
        setOpen: (open) => {
            $("find").hidden = !open;
        },
        setStatus: (text) => {
            $("find-status").textContent = text;
        },
    },
);

/** Copy with the selection (⌘C on macOS; Ctrl+Shift+C elsewhere, where Ctrl+C is the interrupt); paste likewise. Find likewise (⌘F; Ctrl+Shift+F). */
const handleKey = (event: KeyboardEvent): boolean => {
    if (event.type !== "keydown") {
        return true;
    }

    const modifier = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && event.shiftKey;
    const key = event.key.toLowerCase();

    if (modifier && key === "c" && term.hasSelection()) {
        const selection = term.getSelection();

        // xterm skips the key but does not cancel it, so the menu's own Copy would run as well.
        event.preventDefault();

        if (selection.length > MAX_COPY_CHARS) {
            // The main process refuses a copy this large; saying so beats a clipboard that did not change.
            showNotice("The selection is too large to copy.");
        } else {
            quietly(api.copy(selection));
        }

        return false;
    }

    if (modifier && key === "v") {
        event.preventDefault();
        quietly(pasteFromClipboard());

        return false;
    }

    if (modifier && key === "f") {
        event.preventDefault();
        findBar.open();

        return false;
    }

    return true;
};

/** ssh answers 255 when the connection, not the shell, ended. A shell that itself exits with 255 reads the same, and the window cannot tell the two apart. */
const SSH_CONNECTION_LOST = 255;

const endedText = ({ crashed, exitCode, host }: TerminalExit): string => {
    if (host !== undefined) {
        // A crash is the local terminal process, not the connection: the server may be fine and a new shell is enough.
        if (crashed) {
            return `The terminal on ${host} stopped unexpectedly.`;
        }

        return exitCode === SSH_CONNECTION_LOST ? `The connection to ${host} ended.` : `The session on ${host} ended (code ${String(exitCode)}).`;
    }

    return crashed ? "The shell stopped unexpectedly." : `The shell exited (code ${String(exitCode)}).`;
};

const showEnded = (text: string): void => {
    $("ended-text").textContent = text;
    $("ended").hidden = false;
    $("restart").focus();
};

/** What xterm answers to the shell's own queries while it starts (see `input-hold.ts`). */
const startupInput = createInputHold(MAX_INPUT_CHARS);

const start = async (): Promise<void> => {
    // A second request while one is pending would be refused by the main process and report a failure for a shell that started.
    if (state.starting) {
        return;
    }

    state.starting = true;
    state.generation += 1;
    state.ended = false;
    copyPrompt.reset();
    pagePrompt.reset();
    startupInput.clear();
    $("ended").hidden = true;
    // A new shell starts on an empty screen and an empty buffer.
    term.reset();
    fit.fit();

    try {
        await api.start(term.cols, term.rows);

        if (!state.ended) {
            state.running = true;

            const held = startupInput.take();

            if (held.length > 0) {
                await quietly(api.input(held));
            }

            // The window may have been resized while the shell was starting.
            await quietly(api.resize(term.cols, term.rows));
            term.focus();
        }
    } catch (error) {
        showEnded(`The shell could not start: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        state.starting = false;
    }
};

/** The main process refuses until the user allows this shell. The program is told nothing either way; the user is asked once per shell. */
const copyFromProgram = async (text: string): Promise<void> => {
    const { generation } = state;

    // Issued now, so newer than a text refused earlier even while its answer is on the way: an Allow answered meanwhile
    // must not replay that older text over it. A refusal below makes this one the pending text instead.
    copyPrompt.newer();

    let written: boolean;

    try {
        written = await api.programCopy(text);
    } catch {
        // The shell was allowed, but the system refused the write: the person is told, the program is not.
        if (generation === state.generation) {
            showNotice("The text could not be copied.");
        }

        return;
    }

    if (written || generation !== state.generation) {
        return;
    }

    // A copy parsed after the shell's exit (the view writes asynchronously) is refused for want of a shell; nobody can answer for it.
    if (state.ended) {
        return;
    }

    copyPrompt.refused(text);
};

// OSC 52 (tmux, vim, anything over SSH): write only, and never answered. Once the user has allowed this shell it writes whichever
// window the shell is in, focused or not, because the copy changes nothing on screen; until then it only asks.
term.parser.registerOscHandler(OSC_SET_CLIPBOARD, (data) => {
    const action = parseOsc52(data, MAX_COPY_CHARS);

    if (action.kind === "copy") {
        quietly(copyFromProgram(action.text));
    } else if (action.kind === "too-large") {
        showNotice("A program asked to copy more than 1 MiB, so nothing was copied.");
    }

    // Handled in every case: no other handler sees the sequence, and the clipboard is never read back to the program.
    return true;
});
term.parser.registerOscHandler(OSC_OPEN_PAGE, (data) => {
    const page = parsePageRequest(data);

    // One parsed after the shell's exit has nobody to answer for it.
    if (page !== undefined && !state.ended) {
        pagePrompt.ask(page.href);
    }

    return true;
});
term.attachCustomKeyEventHandler(handleKey);
term.onData((data) => {
    if (state.running) {
        quietly(api.input(data));
    } else if (state.starting) {
        startupInput.hold(data);
    }
});
term.onResize(({ cols, rows }) => {
    if (state.running) {
        quietly(api.resize(cols, rows));
    }
});

api.onData((data) => {
    const { generation } = state;

    // The shell is told the text is on screen only once the view has taken it, so a flood is paused at the source.
    // An acknowledgement that outlives its shell would count against the next one.
    term.write(data, () => {
        if (generation === state.generation) {
            quietly(api.ack(data.length));
        }
    });
});

api.onExit((exit: TerminalExit) => {
    state.ended = true;
    state.running = false;
    copyPrompt.reset();
    pagePrompt.reset();
    showEnded(endedText(exit));
});

$("page-open").addEventListener("click", () => {
    pagePrompt.answer(true);
    term.focus();
});
$("page-dismiss").addEventListener("click", () => {
    pagePrompt.answer(false);
    term.focus();
});
$("page-mute").addEventListener("click", () => {
    pagePrompt.mute();
    term.focus();
});
$("restart").addEventListener("click", () => start());
findInput.addEventListener("input", () => findBar.retype(findInput.value));
findCase.addEventListener("change", () => findBar.setCaseSensitive(findCase.checked, findInput.value));
// Enter (the form's submit) finds the next match; Shift+Enter the previous one; Escape closes the bar from any control in it.
$("find").addEventListener("submit", (event) => {
    event.preventDefault();
    findBar.step(findInput.value, false);
});
$("find-previous").addEventListener("click", () => findBar.step(findInput.value, true));
$("find-close").addEventListener("click", () => findBar.close());
$("find").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
        event.preventDefault();
        findBar.close();
    } else if (event.key === "Enter" && event.shiftKey) {
        event.preventDefault();
        findBar.step(findInput.value, true);
    }
});
$("allow-copy").addEventListener("click", () => {
    quietly(copyPrompt.allow(() => api.allowProgramCopy()));
});

/** Follows the system's screen reader: xterm keeps its rows as readable text only in this mode, which costs a copy of the screen as elements. */
const followScreenReader = async (): Promise<void> => {
    let changed = false;

    api.onScreenReader((active) => {
        changed = true;
        term.options.screenReaderMode = active;
    });

    const active = await api.screenReader();

    // A change that arrived while the question was on its way is the newer answer.
    if (!changed) {
        term.options.screenReaderMode = active;
    }
};

window.addEventListener("resize", () => fit.fit());
// A row under the terminal (a notice, the clipboard question, "the shell ended") makes its box smaller, but xterm keeps its
// old pixel size until it is fitted again, so its screen would cover the row and swallow a click on its button.
new ResizeObserver(() => fit.fit()).observe($("terminal"));

/* eslint-disable unicorn/prefer-top-level-await -- the page builds as an IIFE, where top-level await does not parse */
quietly(followScreenReader());
start();
/* eslint-enable unicorn/prefer-top-level-await */
