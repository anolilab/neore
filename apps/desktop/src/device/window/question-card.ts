/**
 * The local window's cards for form questions from coding agents, drawn beside the permission bar. Everything in a question came from the agent
 * and goes in with `textContent` only. A card is kept as long as its question waits (a redraw adds and removes cards, never rebuilds one), so what
 * is typed and the focus survive another question arriving or an answer from the web.
 *
 * The checks here only save a round trip: the core checks the answer again against the question that is waiting (`question-form.ts`).
 */

/* eslint-disable no-param-reassign -- every function here builds or updates a page element it is handed: that is its whole job */
import type { HostQuestionField } from "../../acp/question";
import type { QuestionView } from "../../acp/types";
import { element, ipcMessage } from "./dom";
import type { Draft } from "./question-form";
import { boundsHint, coreFailure, DECLINE_LABEL, initialDrafts, questionsSignature, readForm, SEND_LABEL, waitText } from "./question-form";

interface Api {
    answer: (id: number, answers: ReturnType<typeof readForm>["answers"]) => Promise<void>;
    decline: (id: number) => Promise<void>;
    /** Reads the waiting questions again (an answer given elsewhere makes this one fail, and its card must go). */
    refresh: () => Promise<void>;
}

/** Text boxes longer than this many characters (or with no limit) are a multi-line box. */
const SHORT_TEXT = 120;
/** A choice with more options than this is a drop-down rather than a group of radio buttons. */
const RADIO_LIMIT = 6;

/** Element ids are made here, one counter for every card: a label, a hint and an error line name their control by them. */
const counter = { serial: 0 };

const nextId = (kind: string): string => {
    counter.serial += 1;

    return `acp-q-${kind}-${String(counter.serial)}`;
};

interface Control {
    /** Puts the message next to the field (or removes it). */
    fail: (message: string | undefined) => void;
    focus: () => void;
    root: HTMLElement;
}

/** The star of a required field, or "(optional)": for the eye only, since the control's own attribute says "required" aloud. */
const markFor = (field: HostQuestionField): HTMLElement => {
    const mark = element("span", field.required ? " *" : " (optional)", field.required ? "required-mark" : "muted");

    mark.setAttribute("aria-hidden", "true");

    return mark;
};

const hints = (field: HostQuestionField, describedBy: string[]): HTMLElement[] => {
    const nodes: HTMLElement[] = [];
    const text = [field.description, boundsHint(field)].filter((part): part is string => part !== undefined && part !== "").join(" ");

    if (text !== "") {
        const hint = element("p", text, "muted hint");

        hint.id = nextId("hint");
        describedBy.push(hint.id);
        nodes.push(hint);
    }

    return nodes;
};

const errorLine = (describedBy: string[]): HTMLElement => {
    const line = element("p", "", "field-error");

    line.id = nextId("error");
    line.setAttribute("role", "alert");
    line.hidden = true;
    describedBy.push(line.id);

    return line;
};

const showError = (line: HTMLElement, controls: HTMLElement[], message: string | undefined): void => {
    line.textContent = message ?? "";
    line.hidden = message === undefined;

    for (const control of controls) {
        control.setAttribute("aria-invalid", String(message !== undefined));
    }
};

type SingleControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

/** One control with its label, its hint and its error line. */
const labelled = (field: HostQuestionField, control: SingleControl): Control => {
    const root = element("div", undefined, "field");
    const label = element("label", field.label);
    const describedBy: string[] = [];

    control.id = nextId("input");
    control.setAttribute("aria-required", String(field.required));
    label.htmlFor = control.id;
    label.append(markFor(field));

    const hintNodes = hints(field, describedBy);
    const error = errorLine(describedBy);

    control.setAttribute("aria-describedby", describedBy.join(" "));
    root.append(label, control, ...hintNodes, error);

    return {
        fail: (message) => showError(error, [control], message),
        focus: () => control.focus(),
        root,
    };
};

/** A drop-down whose first entry is no answer. */
const dropDown = (field: HostQuestionField, options: Iterable<readonly [value: string, text: string]>, chosen: string, choose: (value: string) => void): HTMLSelectElement => {
    const select = element("select");

    for (const [value, text] of [["", field.required ? "Choose…" : "(no answer)"] as const, ...options]) {
        const option = element("option", text);

        option.value = value;
        select.append(option);
    }

    select.value = chosen;
    select.addEventListener("change", () => choose(select.value));

    return select;
};

/** A box for text, a number, or a yes/no. */
const singleControl = (field: HostQuestionField, drafts: Map<string, Draft>): Control => {
    const draft = drafts.get(field.id) as string;

    if (field.kind === "boolean") {
        const options = [
            ["yes", "Yes"],
            ["no", "No"],
        ] as const;

        return labelled(field, dropDown(field, options, draft, (value) => drafts.set(field.id, value)));
    }

    if (field.kind === "text" && field.format === undefined && (field.max === undefined || field.max > SHORT_TEXT)) {
        const area = element("textarea");

        area.rows = 3;
        area.value = draft;
        area.addEventListener("input", () => drafts.set(field.id, area.value));

        return labelled(field, area);
    }

    const input = element("input");

    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;

    if (field.kind === "number" || field.kind === "integer") {
        input.inputMode = field.kind === "integer" ? "numeric" : "decimal";
    }

    input.value = draft;
    input.addEventListener("input", () => drafts.set(field.id, input.value));

    return labelled(field, input);
};

/** A group of choices: radio buttons (one), a drop-down (one of many), or check boxes (several). */
const choiceControl = (field: HostQuestionField, drafts: Map<string, Draft>): Control => {
    const choices = field.choices ?? [];
    const picked = (): number[] => (drafts.get(field.id) as number[] | undefined) ?? [];

    if (field.kind === "choice" && choices.length > RADIO_LIMIT) {
        const options = choices.map((text, index) => [String(index), text] as const);

        return labelled(
            field,
            dropDown(field, options, picked().join(","), (value) => drafts.set(field.id, value === "" ? [] : [Number(value)])),
        );
    }

    const describedBy: string[] = [];
    const root = element("fieldset", undefined, "field");
    const legend = element("legend", field.label);
    const name = nextId("group");
    const inputs: HTMLInputElement[] = [];

    legend.append(markFor(field));
    root.append(legend);

    for (const [index, text] of choices.entries()) {
        const row = element("div", undefined, "choice");
        const input = element("input");
        const id = nextId("choice");
        const label = element("label", text);

        input.type = field.kind === "choice" ? "radio" : "checkbox";
        input.name = name;
        input.id = id;
        input.checked = picked().includes(index);
        input.addEventListener("change", () => {
            const now = picked();

            if (field.kind === "choice") {
                drafts.set(field.id, input.checked ? [index] : []);
            } else {
                drafts.set(field.id, input.checked ? [...now.filter((pick) => pick !== index), index] : now.filter((pick) => pick !== index));
            }
        });
        label.htmlFor = id;
        row.append(input, label);
        root.append(row);
        inputs.push(input);
    }

    const hintNodes = hints(field, describedBy);
    const error = errorLine(describedBy);

    root.setAttribute("aria-describedby", describedBy.join(" "));
    root.setAttribute("aria-required", String(field.required));
    root.append(...hintNodes, error);

    return { fail: (message) => showError(error, inputs, message), focus: () => inputs[0]?.focus(), root };
};

const controlFor = (field: HostQuestionField, drafts: Map<string, Draft>): Control =>
    field.kind === "choice" || field.kind === "multi_choice" ? choiceControl(field, drafts) : singleControl(field, drafts);

/** The time left to answer, ticking until `stop`. Counted on the page's own running time, so a change of the computer's clock does not move it. */
const countdown = (waitLeftMs: number): { nodes: HTMLElement[]; stop: () => void } => {
    const until = performance.now() + waitLeftMs;
    const shown = element("p", "", "wait");
    const spoken = element("p", "", "sr-only");

    shown.setAttribute("aria-hidden", "true");
    spoken.setAttribute("role", "status");

    const tick = (): void => {
        const text = waitText(until - performance.now());

        shown.textContent = text.shown;
        shown.classList.toggle("soon", text.isSoon);

        if (spoken.textContent !== text.spoken) {
            spoken.textContent = text.spoken;
        }
    };
    const timer = setInterval(tick, 1000);

    tick();

    return { nodes: [shown, spoken], stop: () => clearInterval(timer) };
};

interface Card {
    form: HTMLFormElement;
    /** Ends the card's countdown: called when the card goes. */
    stop: () => void;
}

/** One question as a form: its message, its fields, "Send answer" and "Decline". Enter in a single-line box sends, a multi-line box takes it as a new line. */
const buildCard = (question: QuestionView, api: Api): Card => {
    const form = element("form", undefined, "question");
    const heading = element("h3", `${question.agentLabel} asks`);
    const message = element("p", question.message, "question-message");
    const wait = countdown(question.waitLeftMs);
    const drafts = initialDrafts(question.fields);
    const built = question.fields.map((field) => {
        return { control: controlFor(field, drafts), id: field.id };
    });
    const controls = new Map(built.map((entry) => [entry.id, entry.control]));
    const failure = element("p", "", "field-error");
    const actions = element("div", undefined, "row");
    const send = element("button", SEND_LABEL, "primary");
    const decline = element("button", DECLINE_LABEL);

    form.noValidate = true;
    form.dataset.questionId = String(question.id);
    heading.id = nextId("title");
    form.setAttribute("aria-labelledby", heading.id);
    failure.setAttribute("role", "alert");
    failure.hidden = true;
    send.type = "submit";
    send.setAttribute("aria-label", `${SEND_LABEL} to ${question.agentLabel}`);
    decline.type = "button";
    decline.setAttribute("aria-label", `${DECLINE_LABEL} the question from ${question.agentLabel}`);
    actions.append(send, decline);
    form.append(heading, message, ...wait.nodes, ...built.map((entry) => entry.control.root), failure, actions);

    const settle = async (action: () => Promise<void>): Promise<void> => {
        failure.hidden = true;

        for (const control of controls.values()) {
            control.fail(undefined);
        }

        send.disabled = true;
        decline.disabled = true;

        try {
            await action();
        } catch (error) {
            // A reason of the core's that names a field is shown at that field in plain words, never as its own token.
            const refused = coreFailure(ipcMessage(error), question.fields);

            if (refused === undefined) {
                failure.textContent = ipcMessage(error);
                failure.hidden = false;
            } else {
                controls.get(refused.id)?.fail(refused.message);
                controls.get(refused.id)?.focus();
            }
        } finally {
            send.disabled = false;
            decline.disabled = false;

            // A question answered elsewhere fails here, and its card must still go.
            try {
                await api.refresh();
            } catch {
                // The answer's own error is the one to show.
            }
        }
    };

    form.addEventListener("submit", (event) => {
        event.preventDefault();

        const { answers, errors } = readForm(question.fields, drafts);

        for (const field of question.fields) {
            controls.get(field.id)?.fail(errors.get(field.id));
        }

        const [first] = errors.keys();

        if (first !== undefined) {
            controls.get(first)?.focus();

            return;
        }

        settle(() => api.answer(question.id, answers));
    });
    decline.addEventListener("click", () => {
        settle(() => api.decline(question.id));
    });

    return { form, stop: wait.stop };
};

/** What the container shows, so a redraw can keep the cards that are still waiting. */
export interface QuestionBar {
    render: (questions: QuestionView[]) => void;
}

/**
 * Keeps `container` in step with the waiting questions: a card is made when its question first appears and removed when it is gone, in the order
 * the core lists them. A change in the set is the only thing that touches the page.
 */
export const questionBar = (container: HTMLElement, api: Api): QuestionBar => {
    const cards = new Map<number, Card>();
    let shown = "";

    return {
        render: (questions) => {
            const signature = questionsSignature(questions);

            if (signature === shown) {
                return;
            }

            shown = signature;

            const waiting = new Set(questions.map((question) => question.id));

            for (const [id, card] of cards) {
                if (waiting.has(id)) {
                    continue;
                }

                card.stop();
                card.form.remove();
                cards.delete(id);
            }

            // A new question has a higher id than every one waiting, so appending it keeps the core's order; a card already there is left alone.
            for (const question of questions) {
                if (cards.has(question.id)) {
                    continue;
                }

                const card = buildCard(question, api);

                cards.set(question.id, card);
                container.append(card.form);
            }

            container.hidden = cards.size === 0;
        },
    };
};
