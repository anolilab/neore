/**
 * Opens every page story with private details covered and looks for a value that shows. Nothing here is a list written by hand: the
 * pages are all of `pages/`, and the values are those the mock backend answered under a private name (the names the repository rule
 * `private-value-in-markup` knows). It reads each change of the document as it happens, so a value that shows for a moment fails too.
 *
 * A story's `play` runs as well, for the dialogs it opens. One that looks for a value which is covered now stops there; that is no
 * failure here, the stories' own run is where a `play` must pass.
 *
 * Split over the files beside this one, which run at the same time.
 */
import type { Meta, StoryObj } from "@storybook/react-vite";
import { composeStory, setProjectAnnotations } from "@storybook/react-vite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isHiding, setHiding } from "@/features/hiding/lib/hiding";

// eslint-disable-next-line import/no-relative-packages -- the one list the repository rule reads too; `scripts/` is no package
import { PRIVATE_NAMES } from "../../../../../scripts/repo-rules/private-names.mjs";
import { worker } from "../../../.storybook/msw";
import preview from "../../../.storybook/preview";

/** Shorter values ("app_", "1") stand in half the page's own words. */
const MIN_VALUE_LENGTH = 6;
/** A value that is an address is private under any name: `username`, `invited`. */
const ADDRESS = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/iu;

/** A page is done when it and the answers were still this long, and nothing in it says that it loads. */
const STILL_MS = 1000;
/** A page that asked for nothing yet may still be loading its own code. */
const FIRST_ANSWER_MS = 4000;
/** One that never comes to rest (a loading state for its own sake, something that moves) is read as it is by then. */
const LIMIT_MS = 10_000;
const LOADING = '[data-slot="skeleton"], [aria-busy="true"]';

/** When the page or the answers last changed. */
const changed = { at: 0 };
const values = new Set<string>();
/** What the mock backend answered in this story, the session apart. */
const answers: string[] = [];
/** The answers still being read. */
const reading = new Set<Promise<void>>();
/** The person's own name, as the session gives it. */
const session: { name?: string } = {};
/** Every text and attribute that was in the document at some moment. */
const seen = new Set<string>();

const collect = (answer: unknown, isApiKey: boolean): void => {
    if (Array.isArray(answer)) {
        for (const entry of answer) {
            collect(entry, isApiKey);
        }
    } else if (typeof answer === "object" && answer !== null) {
        for (const [name, value] of Object.entries(answer)) {
            if (
                typeof value === "string" &&
                value.length >= MIN_VALUE_LENGTH &&
                (PRIVATE_NAMES.has(name) || ADDRESS.test(value) || (isApiKey && (name === "key" || name === "start") && !("value" in answer)))
            ) {
                values.add(value);
            } else {
                collect(value, isApiKey);
            }
        }
    }
};

const collectFrom = async (request: Request, response: Response): Promise<void> => {
    const answer: unknown = await response
        .clone()
        .json()
        .catch(() => null);
    const isRpc = request.url.includes("/_lunora/");

    if (request.url.endsWith("/get-session")) {
        session.name = (answer as { user?: { name?: string } } | null)?.user?.name;
    } else {
        const text = JSON.stringify(answer);

        // Some pages ask the same again and again; only an answer with something new keeps the test waiting.
        if (!answers.includes(text)) {
            answers.push(text);
            changed.at = performance.now();
        }
    }

    collect(answer, !isRpc || JSON.stringify(answer).includes('"scopes"'));
};

const readFields = (): void => {
    for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
        // What the browser itself masks is no leak.
        if (field.type !== "password") {
            seen.add(field.value);
        }
    }
};

const read = (node: Node): void => {
    if (node instanceof Element) {
        if (!node.matches("script, style")) {
            seen.add(node.outerHTML);
        }
    } else {
        seen.add(node.textContent ?? "");
    }
};

const observer = new MutationObserver((records) => {
    for (const record of records) {
        if (record.type === "childList") {
            record.addedNodes.forEach((node) => read(node));
        } else if (record.type === "attributes") {
            seen.add((record.target as Element).getAttribute(record.attributeName ?? "") ?? "");
        } else {
            read(record.target);
        }
    }

    changed.at = performance.now();
    readFields();
});

/** Resolves once the page has its data. Settings load a tab's code first, and ask for its data only then. */
const pageAtRest = async (): Promise<void> => {
    const started = performance.now();

    await vi.waitFor(
        () => {
            const now = performance.now();
            const isStill = now - changed.at >= STILL_MS && reading.size === 0 && document.querySelector(LOADING) === null;
            const hasAnswers = answers.length > 0 || now - started >= FIRST_ANSWER_MS;

            expect((isStill && hasAnswers) || now - started >= LIMIT_MS).toBe(true);
        },
        { interval: 100, timeout: LIMIT_MS + STILL_MS },
    );
};

const lookedFor = (): string[] => {
    const { name = "" } = session;

    // Not a guest's, which is no name ("Guest"), and not one the page's data has too: for a commit's author, or another account.
    return name.length < MIN_VALUE_LENGTH || answers.some((answer) => answer.includes(name)) ? [...values] : [...values, name];
};

const leaks = (): string[] =>
    lookedFor().flatMap((value) => {
        const place = [...seen].find((text) => text.includes(value));

        if (place === undefined) {
            return [];
        }

        const at = place.indexOf(value);

        return [`${value} in …${place.slice(Math.max(0, at - 160), at + value.length + 40)}…`];
    });

type StoryModule = Record<string, StoryObj> & { default: Meta };

/** Without the stories of hiding itself: they open pages of the others, and turn hiding off as they end, in the middle of the next test. */
const pages = Object.entries(import.meta.glob<StoryModule>(["../pages/*.stories.tsx", "!../pages/hiding.stories.tsx"]));

const onMocked = ({ request, response }: { request: Request; response: Response }): void => {
    const collected = collectFrom(request, response);

    reading.add(collected);
    void collected.finally(() => reading.delete(collected));
};

/** The pages of part `part` (from 0) of `parts`, each with every story. */
export const testPagesForLeaks = async (part: number, parts: number): Promise<void> => {
    setProjectAnnotations([preview]);

    const modules = await Promise.all(
        pages.filter((_page, index) => index % parts === part).map(async ([file, load]): Promise<[string, StoryModule]> => [file, await load()]),
    );
    const found = { values: 0 };

    beforeEach(() => {
        values.clear();
        seen.clear();
        answers.length = 0;
        delete session.name;
        setHiding(true);
        worker.events.on("response:mocked", onMocked);
        observer.observe(document, { attributes: true, characterData: true, childList: true, subtree: true });
    });

    afterEach(() => {
        observer.disconnect();
        worker.events.removeListener("response:mocked", onMocked);
    });

    for (const [file, { default: meta, ...stories }] of modules) {
        describe(file, () => {
            for (const [name, story] of Object.entries(stories)) {
                it(name, async () => {
                    const { play } = story;
                    const Story = composeStory(
                        {
                            ...story,
                            play:
                                play &&
                                (async (context) => {
                                    try {
                                        await play(context);
                                    } catch {
                                        // It looked for a text that is covered now.
                                    }
                                }),
                        },
                        meta,
                    );

                    await Story.run();
                    await pageAtRest();
                    readFields();
                    read(document.body);
                    found.values += values.size;

                    expect(isHiding()).toBe(true);
                    expect(leaks()).toStrictEqual([]);
                });
            }
        });
    }

    // Hiding stays on from one story to the next: turned off in between, the page that is still there would show its values to the next test.
    afterAll(() => {
        setHiding(false);
        // A test that finds no value to look for proves nothing.
        expect(found.values).toBeGreaterThan(0);
    });
};
