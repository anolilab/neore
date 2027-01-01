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
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { setHiding } from "@/features/hiding/lib/hiding";

// eslint-disable-next-line import/no-relative-packages -- the one list the repository rule reads too; `scripts/` is no package
import { PRIVATE_NAMES } from "../../../../../scripts/repo-rules/private-names.mjs";
import { worker } from "../../../.storybook/msw";
import preview from "../../../.storybook/preview";

/** Shorter values ("app_", "1") stand in half the page's own words. */
const MIN_VALUE_LENGTH = 6;
/** A value that is an address is private under any name: `username`, `invited`. */
const ADDRESS = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/iu;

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
                (PRIVATE_NAMES.has(name) || ADDRESS.test(value) || (isApiKey && (name === "key" || name === "start")))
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
        answers.push(JSON.stringify(answer));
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

    readFields();
});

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

const pages = Object.entries(import.meta.glob<StoryModule>("../pages/*.stories.tsx"));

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
        setHiding(false);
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
                    await Promise.all(reading);
                    readFields();
                    read(document.body);
                    found.values += values.size;

                    expect(leaks()).toStrictEqual([]);
                });
            }
        });
    }

    // A test that finds no value to look for proves nothing.
    afterAll(() => {
        expect(found.values).toBeGreaterThan(0);
    });
};
