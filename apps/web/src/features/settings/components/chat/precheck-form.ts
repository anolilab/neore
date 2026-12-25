/** The "check first" option as its form holds it, and as the server stores it. Apart from the fields, so a form's own rules can use it without them. */

/** What a scheduled routine or a recurring task checks first, as the server stores it (`vPrecheck`). */
export interface PrecheckConfig {
    model?: boolean;
    sources: ({ kind: "page"; selector?: string; url: string } | { kind: "thread"; threadId: string })[];
}

type PrecheckKind = PrecheckConfig["sources"][number]["kind"];

/** One source row of the form; the fields of the other kind stay empty. */
export interface PrecheckFormSource {
    kind: PrecheckKind;
    selector: string;
    threadId: string;
    url: string;
}

export interface PrecheckFormState {
    enabled: boolean;
    model: boolean;
    sources: PrecheckFormSource[];
}

export const EMPTY_SOURCE: PrecheckFormSource = { kind: "page", selector: "", threadId: "", url: "" };

export const EMPTY_PRECHECK: PrecheckFormState = { enabled: false, model: false, sources: [EMPTY_SOURCE] };

/** The form for a stored option; a routine or a task without one starts switched off. */
export const precheckFormFromRow = (precheck: PrecheckConfig | null): PrecheckFormState => {
    if (!precheck) {
        return EMPTY_PRECHECK;
    }

    return {
        enabled: true,
        model: precheck.model === true,
        sources: precheck.sources.map((source) =>
            source.kind === "page"
                ? { ...EMPTY_SOURCE, selector: source.selector ?? "", url: source.url }
                : { ...EMPTY_SOURCE, kind: "thread", threadId: source.threadId },
        ),
    };
};

const sourceFromForm = (source: PrecheckFormSource): PrecheckConfig["sources"][number] | undefined => {
    if (source.kind === "thread") {
        return source.threadId === "" ? undefined : { kind: "thread", threadId: source.threadId };
    }

    const url = source.url.trim();
    const selector = source.selector.trim();

    return url === "" ? undefined : { kind: "page", ...(selector !== "" && { selector }), url };
};

/** The option to send, or `undefined` while it is off or not a complete one. The server checks the rest. */
export const precheckFromForm = (form: PrecheckFormState): PrecheckConfig | undefined => {
    if (!form.enabled) {
        return undefined;
    }

    const sources = form.sources.flatMap((source) => sourceFromForm(source) ?? []);

    return sources.length === form.sources.length && sources.length > 0 ? { ...(form.model && { model: true }), sources } : undefined;
};

/** Whether the option is switched on but missing what it needs. */
export const precheckIsIncomplete = (form: PrecheckFormState): boolean => form.enabled && precheckFromForm(form) === undefined;
