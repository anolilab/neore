/** The ticks under the switch that shows what coding agents used: one for each source, with the words that ask for it. */
import type { UsageSource } from "../../agent-usage/sources";
import { USAGE_SOURCES } from "../../agent-usage/sources";
import { $, element } from "./dom";

interface SourceText {
    /** Which folders are read. */
    help: string;
    name: string;
    question: string;
}

/** The folders of each source, as every text that asks for them or tells of them has it. */
const FOLDERS: Readonly<Record<UsageSource, string>> = {
    claude_codex: "the logs in .claude and .codex in your home folder, or where you set them to be",
    opencode: "its database in .local/share/opencode in your home folder, or where you set it to be, and the message files of older versions beside it",
    pi: "the sessions in .pi/agent/sessions in your home folder, or where you set them to be",
};

const SENT = "It sends your account numbers for each day and model: tokens, answers and an estimated cost, and whether they were used in Neore or outside it. No text, no file names and no folders.";

/** That database holds the chats too, and OpenCode has it open. */
const DATABASE =
    "The database holds your chats as well: Neore takes out of it only times, providers, models, token counts, the kind of each entry, how it ended, and ids, never their text, and changes nothing in it. The provider, the kind, the end and the ids are not sent. The answers OpenCode got through Claude Code count as Claude Code's, only with that tick.";

const questionOf = (source: UsageSource, asked: string, end: string): string => `${asked} Neore then reads ${FOLDERS[source]}. ${SENT} ${end}`;

const FIRST_ASKED = "Show what Claude Code and Codex used on this computer on your usage page?";

/** What the switch asks, which ticks Claude Code and Codex. */
export const SWITCH_QUESTION = questionOf(
    "claude_codex",
    FIRST_ASKED,
    "Switching it off deletes what this computer sent. Other agents have a tick of their own, which stays off until you set it.",
);

export const SOURCE_TEXT: Readonly<Record<UsageSource, SourceText>> = {
    claude_codex: {
        help: `Reads ${FOLDERS.claude_codex}.`,
        name: "Claude Code and Codex",
        question: questionOf("claude_codex", FIRST_ASKED, "Taking the tick off deletes what this computer sent of these two."),
    },
    opencode: {
        help: `Reads ${FOLDERS.opencode}. ${DATABASE}`,
        name: "OpenCode",
        question: questionOf(
            "opencode",
            "Show what OpenCode used on this computer on your usage page too?",
            `${DATABASE} Taking the tick off deletes what this computer sent of OpenCode.`,
        ),
    },
    pi: {
        help: `Reads ${FOLDERS.pi}.`,
        name: "Pi",
        question: questionOf("pi", "Show what Pi used on this computer on your usage page too?", "Taking the tick off deletes what this computer sent of Pi."),
    },
};

export const sourceBoxId = (source: UsageSource): string => `agent-usage-${source}`;

/** What the ticks show. */
interface Ticks {
    /** Why the last change of a source was not saved. */
    failureOf: (source: UsageSource) => string | undefined;
    /** Whether the switch above them is on: without it nothing is read, whatever is ticked. */
    isOn: boolean;
    ticked: ReadonlyArray<UsageSource>;
}

/** Makes the ticks. `onChange` gets the box a person changed. Returns what draws them again. */
export const initUsageSources = (onChange: (source: UsageSource, event: Event) => Promise<void>): ((ticks: Ticks) => void) => {
    const boxes = USAGE_SOURCES.map((source) => {
        const id = sourceBoxId(source);
        const { help: helpText, name } = SOURCE_TEXT[source];
        const box = element("input");
        const label = element("label", undefined, "check touch");
        const help = element("p", helpText, "muted");
        const error = element("p", undefined, "error");

        box.type = "checkbox";
        box.id = id;
        box.disabled = true;
        help.id = `${id}-help`;
        error.id = `${id}-error`;
        error.hidden = true;
        error.setAttribute("role", "alert");
        box.setAttribute("aria-describedby", `${help.id} ${error.id}`);
        label.append(box, ` ${name}`);
        box.addEventListener("change", async (event) => await onChange(source, event));
        $("agent-usage-sources").append(label, help, error);

        return { box, error, source };
    });

    return ({ failureOf, isOn, ticked }) => {
        for (const { box, error, source } of boxes) {
            const failure = failureOf(source);

            box.checked = ticked.includes(source);
            box.disabled = !isOn;
            error.textContent = failure ?? "";
            error.hidden = failure === undefined;
        }
    };
};
