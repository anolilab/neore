/**
 * The panel's controls: tabs, address field, width. It reaches the main process only through `window.neoreBrowser`. Titles, addresses
 * and errors come from web pages, so all of it is set as text.
 */
import type { TabView } from "../panel";
import type { OpenQuestion } from "../questions";
import type { BrowserControlsApi, ControlsView, PointingView } from "./api";

const api = (globalThis as unknown as { neoreBrowser: BrowserControlsApi }).neoreBrowser;

const $ = <Found extends HTMLElement>(id: string): Found => {
    const element = document.querySelector<Found>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

const address = $<HTMLInputElement>("address");
const status = $("status");
const buttons = {
    back: $<HTMLButtonElement>("back"),
    external: $<HTMLButtonElement>("external"),
    forward: $<HTMLButtonElement>("forward"),
    reload: $<HTMLButtonElement>("reload"),
};
const edge = $("edge");

/** The keyboard's step on the panel's edge. */
const EDGE_STEP = 32;

const page: { active?: TabView; editing: boolean } = { editing: false };

const show = (text: string, isError = false): void => {
    status.textContent = text;
    status.toggleAttribute("data-error", isError);
};

const nameOf = (tab: TabView): string => {
    if (tab.title !== "") {
        return tab.title;
    }

    return tab.url === "" ? "New tab" : tab.url;
};

interface TabRow {
    box: HTMLElement;
    close: HTMLButtonElement;
    select: HTMLButtonElement;
}

/** Each tab's row is made once and updated in place: a page that keeps changing its title must not take the buttons from under a click. */
const rows = new Map<string, TabRow>();

const createRow = (id: string): TabRow => {
    const box = document.createElement("div");
    const select = document.createElement("button");
    const close = document.createElement("button");

    box.className = "tab";
    // The tablist owns the tab itself; the box around it and its close button is layout only.
    box.setAttribute("role", "presentation");
    select.type = "button";
    select.setAttribute("role", "tab");
    select.addEventListener("click", () => {
        api.activateTab(id);
    });
    close.type = "button";
    close.textContent = "×";
    close.addEventListener("click", () => {
        api.closeTab(id);
    });
    box.append(select, close);

    return { box, close, select };
};

const renderTabs = (tabs: ReadonlyArray<TabView>): void => {
    const known = new Set(tabs.map((tab) => tab.id));

    for (const [id, row] of rows) {
        if (known.has(id)) {
            continue;
        }

        row.box.remove();
        rows.delete(id);
    }

    for (const [index, tab] of tabs.entries()) {
        const row = rows.get(tab.id) ?? createRow(tab.id);
        const list = $("tabs");

        rows.set(tab.id, row);

        if (list.children[index] !== row.box) {
            list.insertBefore(row.box, list.children[index] ?? null);
        }

        row.box.toggleAttribute("data-active", tab.active);
        row.select.setAttribute("aria-selected", String(tab.active));
        row.select.tabIndex = tab.active ? 0 : -1;
        row.select.textContent = `${tab.profile === "person" ? "" : "Agent: "}${nameOf(tab)}`;
        row.select.title = tab.url;
        row.close.setAttribute("aria-label", `Close ${nameOf(tab)}`);
    }
};

const statusOf = (tab: TabView): string => {
    if (tab.notice !== undefined) {
        return tab.notice;
    }

    if (tab.loading) {
        return "Loading…";
    }

    return tab.url.startsWith("http://") ? "This connection is not encrypted." : "";
};

interface Words {
    allow: string;
    detail: string;
    heading: string;
    refuse: string;
}

const certificateWords = ({ fingerprint, issuer, problems, site, subject }: Extract<OpenQuestion, { kind: "certificate" }>): Words => {
    return {
        allow: "Open anyway",
        detail: [
            ...problems,
            "Someone on the network could be answering in its place and read what you send, your sign-in included. Open it only if this server is yours or you know it.",
            "This holds for this address and this certificate until you take it back or quit Neore.",
            `The certificate says it is for “${subject}”, from “${issuer}”.`,
            `Fingerprint (SHA-256): ${fingerprint}`,
        ].join("\n"),
        heading: `The certificate of ${site} is not trusted`,
        refuse: "Don't open",
    };
};

const loginWords = (question: Extract<OpenQuestion, { kind: "login" }>): Words => {
    const lines = [
        question.retry ? "That user name or password was not accepted." : "",
        question.realm === "" ? "" : `It calls itself “${question.realm}”.`,
        question.encrypted ? "" : "This connection is not protected: others on the network can read the password.",
        question.proxy ? "You stay signed in to it until you quit Neore." : "",
    ];

    return {
        allow: "Sign in",
        detail: lines.filter((line) => line !== "").join("\n"),
        heading: `${question.proxy ? "The proxy " : ""}${question.site} asks for a user name and password`,
        refuse: "Cancel",
    };
};

/** What each kind of question says. The site comes from the browser; a page's own words are only ever in quotes under its name. */
const wordsOf = (question: OpenQuestion): Words => {
    switch (question.kind) {
        case "certificate": {
            return certificateWords(question);
        }
        case "dialog": {
            return { allow: "OK", detail: `“${question.message}”`, heading: `${question.site} says`, refuse: question.type === "confirm" ? "Cancel" : "" };
        }
        case "download": {
            return {
                allow: "Save…",
                detail: `${question.file}${question.from === undefined ? "" : `, from ${question.from}`}\nFiles from the internet can harm this computer. Save it only if you trust this site.`,
                heading: `${question.site} wants to save a file`,
                refuse: "Don't save",
            };
        }
        case "login": {
            return loginWords(question);
        }
        default: {
            const devices = [question.camera ? "camera" : "", question.microphone ? "microphone" : ""].filter((device) => device !== "").join(" and ");

            return {
                allow: "Allow",
                detail: "It can use this until you stop it here or quit Neore.",
                heading: `${question.site} wants to use your ${devices}`,
                refuse: "Don't allow",
            };
        }
    }
};

/** The fields of a login question. */
const login = { name: $<HTMLInputElement>("username"), remember: $<HTMLInputElement>("remember"), secret: $<HTMLInputElement>("password") };

/** A question that appeared under a click or a keystroke meant for the page before it is not answered by it. */
const ANSWER_DELAY_MS = 500;

const asked: { at: number; id?: string } = { at: 0 };

const renderQuestion = (question: OpenQuestion | undefined): void => {
    $("question").hidden = question === undefined;

    if (question?.id === asked.id) {
        return;
    }

    // The keyboard leaves with the question it was in: what is still being typed is not for the next one, which another site may ask.
    if (document.activeElement instanceof HTMLElement && $("question").contains(document.activeElement)) {
        document.activeElement.blur();
    }

    asked.id = question?.id;
    asked.at = performance.now();
    login.name.value = "";
    login.secret.value = "";
    login.remember.checked = false;

    if (question === undefined) {
        return;
    }

    const words = wordsOf(question);
    const isLogin = question.kind === "login";
    // The answer that stands out is the safe one.
    const isWarning = question.kind === "certificate";

    $("question-heading").textContent = words.heading;
    $("question-detail").textContent = words.detail;
    $("question-login").hidden = !isLogin;
    $("remember-row").hidden = question.kind === "login" && question.proxy;
    $("allow").textContent = words.allow;
    $("refuse").textContent = words.refuse;
    $("refuse").hidden = words.refuse === "";
    $("allow").classList.toggle("primary", !isWarning);
    $("refuse").classList.toggle("primary", isWarning);
};

const answer = (allow: boolean): void => {
    const question = page.active?.question;

    const isTooSoon = performance.now() - asked.at < ANSWER_DELAY_MS;

    if (isTooSoon || question === undefined || page.active === undefined) {
        return;
    }

    api.answer(page.active.id, question.id, { allow, password: login.secret.value, remember: login.remember.checked, username: login.name.value });
    login.secret.value = "";
};

const findText = $<HTMLInputElement>("find");

const search = (forward: boolean): void => {
    if (page.active !== undefined) {
        api.find(page.active.id, findText.value, forward);
    }
};

const closeFind = (): void => {
    $("find-bar").hidden = true;
    findText.value = "";
    search(true);
};

const renderFind = (tab: TabView | undefined): void => {
    const { active = 0, matches = 0 } = tab?.find ?? {};

    $("find-count").textContent = findText.value === "" ? "" : `${String(active)}/${String(matches)}`;
};

const renderAccess = (tab: TabView | undefined): void => {
    const used = [tab?.access.camera === true ? "camera" : "", tab?.access.microphone === true ? "microphone" : ""].filter((device) => device !== "");

    $("access").hidden = used.length === 0;
    $("access-text").textContent = `This site may use your ${used.join(" and ")}.`;
};

const renderCertificate = (tab: TabView | undefined): void => {
    const isAccepted = tab?.certificate === "accepted";

    $("insecure").hidden = !isAccepted;
    $("exception").hidden = !isAccepted;
};

const renderAgent = (tab: TabView | undefined): void => {
    const mark = tab?.agent;

    $("agent").hidden = mark === undefined;

    if (mark === undefined) {
        return;
    }

    const working = mark.busy ? "An agent is working in this page now." : "An agent uses this page.";

    $("agent-text").textContent = mark.held ? "You have this page. The agent waits." : working;
    $("agent-hold").textContent = mark.held ? "Give it back" : "Take control";
};

const point = $<HTMLButtonElement>("point");

const renderPointing = ({ isActive, isAvailable, isHeld, isSending, isSupported, isWaiting, message, notes }: PointingView): void => {
    $("keys-held").hidden = !isHeld;
    point.hidden = !isSupported;
    point.disabled = !isActive && !isAvailable;
    point.setAttribute("aria-pressed", String(isActive));
    $("pointing").hidden = !isActive;
    $("pointing-text").textContent = isWaiting ? "Waiting for the agent…" : "Pointing. The page gets no clicks.";
    // While pointing, the picker shows the notes and what went wrong: a line more here would move the page under the outline.
    $("notes-waiting").hidden = isActive || notes === 0;
    $("notes-count").textContent = notes === 1 ? "1 note waits" : `${String(notes)} notes wait`;
    $<HTMLButtonElement>("notes-hand-over").disabled = isSending || !isSupported;
    $("notes-message").hidden = isActive || message === "";
    $("notes-message").textContent = message;
};

const render = (view: ControlsView): void => {
    const active = view.tabs.find((tab) => tab.active);

    if (active?.id !== page.active?.id) {
        // The search belongs to the page that was searched.
        $("find-bar").hidden = true;
        findText.value = "";
    }

    // Another tab, or another page while nobody is typing: what was typed is not this page's address. A page that keeps changing its
    // address must not take the words from under the person's fingers.
    if (active?.id !== page.active?.id || (document.activeElement !== address && active?.url !== page.active?.url)) {
        page.editing = false;
    }

    page.active = active;
    renderTabs(view.tabs);

    if (!page.editing) {
        address.value = active?.url ?? "";
    }

    buttons.back.disabled = active?.canGoBack !== true;
    buttons.forward.disabled = active?.canGoForward !== true;
    // A first page still on its way has no address yet, and can be stopped.
    buttons.reload.disabled = active === undefined || (active.url === "" && !active.loading);
    buttons.external.disabled = active === undefined || active.url === "";

    const loading = active?.loading === true;

    buttons.reload.textContent = loading ? "×" : "↻";
    buttons.reload.setAttribute("aria-label", loading ? "Stop loading" : "Reload");
    buttons.reload.title = loading ? "Stop loading" : "Reload";
    renderQuestion(active?.question);
    renderFind(active);
    renderAccess(active);
    renderCertificate(active);
    renderAgent(active);
    renderPointing(view.pointing);
    show(active?.error ?? (active === undefined ? "" : statusOf(active)), active?.error !== undefined);
};

const update = async (): Promise<void> => {
    render(await api.view());
};

const go = (action: "back" | "forward"): void => {
    if (page.active !== undefined) {
        api.go(page.active.id, action);
    }
};

point.addEventListener("click", () => {
    api.point(point.getAttribute("aria-pressed") !== "true");
});
$("point-done").addEventListener("click", () => {
    api.point(false);
});
$("notes-hand-over").addEventListener("click", () => {
    api.notesHandOver();
});
$("notes-discard").addEventListener("click", () => {
    api.notesDiscard();
});
$("new-tab").addEventListener("click", () => {
    api.newTab();
});
$("close-panel").addEventListener("click", () => {
    api.closePanel();
});
buttons.back.addEventListener("click", () => go("back"));
buttons.forward.addEventListener("click", () => go("forward"));
buttons.reload.addEventListener("click", () => {
    if (page.active !== undefined) {
        api.go(page.active.id, page.active.loading ? "stop" : "reload");
    }
});
buttons.external.addEventListener("click", () => {
    if (page.active !== undefined) {
        api.openExternally(page.active.id);
    }
});

$("tabs").addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const tabs = [...document.querySelectorAll<HTMLElement>("[role=tab]")];
    const index = tabs.indexOf(document.activeElement as HTMLElement);

    if (step !== undefined && index !== -1) {
        event.preventDefault();

        const next = tabs[(index + step + tabs.length) % tabs.length];

        next?.focus();
        next?.click();
    }
});

address.addEventListener("input", () => {
    page.editing = true;
});
address.addEventListener("focus", () => address.select());
address.addEventListener("blur", () => {
    page.editing = false;
    address.value = page.active?.url ?? "";
});
address.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") {
        return;
    }

    page.editing = false;
    address.value = page.active?.url ?? "";
    address.select();
});
$("address-row").addEventListener("submit", async (event) => {
    event.preventDefault();

    if (page.active === undefined || address.value.trim() === "") {
        return;
    }

    page.editing = false;

    if (!(await api.navigate(page.active.id, address.value))) {
        page.editing = true;
        show("That is not a web address. The browser panel has no search.", true);
    }
});

// The panel ends at the window's right edge, so its width is the distance from the pointer to that edge.
edge.addEventListener("pointerdown", (event) => edge.setPointerCapture(event.pointerId));
edge.addEventListener("pointermove", (event) => {
    if (edge.hasPointerCapture(event.pointerId)) {
        api.resize(window.innerWidth - event.clientX, false);
    }
});
edge.addEventListener("pointerup", (event) => {
    api.resize(window.innerWidth - event.clientX, true);
});
edge.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: EDGE_STEP, ArrowRight: -EDGE_STEP }[event.key];

    if (step !== undefined) {
        event.preventDefault();
        api.resize(window.innerWidth + step, true);
    }
});

$("question").addEventListener("submit", (event) => {
    event.preventDefault();
    answer(true);
});
$("refuse").addEventListener("click", () => answer(false));
$("question").addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
        answer(false);
    }
});
$("agent-hold").addEventListener("click", () => {
    if (page.active?.agent !== undefined) {
        api.hold(page.active.id, !page.active.agent.held);
    }
});
$("access-revoke").addEventListener("click", () => {
    if (page.active !== undefined) {
        api.revokeAccess(page.active.id);
    }
});
$("distrust").addEventListener("click", () => {
    if (page.active !== undefined) {
        api.distrust(page.active.id);
    }
});
findText.addEventListener("input", () => search(true));
findText.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
        closeFind();
    }
});
$("find-bar").addEventListener("submit", (event) => {
    event.preventDefault();
    search(true);
});
$("find-previous").addEventListener("click", () => search(false));
$("find-close").addEventListener("click", closeFind);

// The page below moves down for what the controls show, so a question never covers it or is covered by it.
new ResizeObserver(() => {
    api.setHeight($("root").offsetHeight);
}).observe($("root"));

api.onChanged(update);
api.onFind(() => {
    $("find-bar").hidden = false;
    findText.focus();
    findText.select();
});
// The keyboard came here without the person choosing it: what they are still typing must reach nothing. It goes to the line that says why,
// which is last in the document, so Tab does not go on from it to a button or a field.
api.onDropKeyboard(() => {
    const line = $("keys-held");

    line.hidden = false;
    line.focus();
});
api.onFocusAddress(() => address.focus());
// eslint-disable-next-line unicorn/prefer-top-level-await -- the page builds as an IIFE, where top-level await does not parse
update();
