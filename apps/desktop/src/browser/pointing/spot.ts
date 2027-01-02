/**
 * What goes with a note about a place on a page: an allow-list of the element's words, each one bounded, one line, without invisible characters, and
 * left out whole when it holds a secret. All of it is the page's own words. The site and the backend check the same bounds again.
 */
import { secretSpans } from "@neore/ai/utils";

import { plainAddress, shortened, titleOf, wordsOf } from "../agent/snapshot.js";
import type { SpotFacts } from "../agent/spots.js";

export const SPOT_LIMITS = {
    address: 1500,
    classes: 120,
    frameSite: 100,
    id: 80,
    name: 120,
    path: 300,
    role: 40,
    tag: 40,
    testId: 80,
    text: 200,
    title: 200,
} as const;

export interface SpotWords {
    classes: string;
    frameSite?: string;
    id: string;
    name: string;
    path: string;
    role: string;
    tag: string;
    testId: string;
    text: string;
}

export interface PageWords {
    address: string;
    title: string;
}

const line = (value: string, limit: number): string => {
    // One less: a cut line ends in "…".
    const words = wordsOf(value, limit - 1);

    return secretSpans(words).length === 0 ? words : "";
};

export const spotWords = (facts: SpotFacts, frameSite?: string): SpotWords => {
    const site = frameSite === undefined ? "" : line(frameSite, SPOT_LIMITS.frameSite);

    return {
        classes: line(facts.classes, SPOT_LIMITS.classes),
        ...(site !== "" && { frameSite: site }),
        id: line(facts.id, SPOT_LIMITS.id),
        name: facts.isPrivate ? "" : line(facts.name, SPOT_LIMITS.name),
        path: line(facts.path, SPOT_LIMITS.path),
        role: line(facts.role, SPOT_LIMITS.role),
        tag: line(facts.tag, SPOT_LIMITS.tag),
        testId: line(facts.testId, SPOT_LIMITS.testId),
        text: facts.isPrivate ? "" : line(facts.text, SPOT_LIMITS.text),
    };
};

/** The page a note is about: its address without the values in it, and only its origin should the rest hold a secret. */
export const pageWords = (url: string, title: string): PageWords => {
    const address = plainAddress(url).slice(0, SPOT_LIMITS.address);
    // Without the names of its values, which the finder would take for a secret (`?token=…`): what can hold one is the path.
    const [path = ""] = address.split("?", 1);

    return {
        address: secretSpans(path).length === 0 ? address : (URL.parse(url)?.origin ?? ""),
        title: line(titleOf({ title, url }), SPOT_LIMITS.title),
    };
};

/** The element's kind and name in a few words, for the outline and for a screen reader. */
export const labelOf = ({ name, role, tag, text }: Pick<SpotWords, "name" | "role" | "tag" | "text">): string => {
    const kind = ["", "generic", "none"].includes(role) ? tag : role;
    const words = name === "" ? text : name;

    return words === "" ? kind : `${kind} “${shortened(words, 60)}”`;
};

/** The label of an outline while the pointer moves: the three words the page's accessibility tree gives, cleaned as the note's words are. */
export const glanceLabel = ({ name, role, tag }: Pick<SpotFacts, "name" | "role" | "tag">): string =>
    labelOf({ name: line(name, SPOT_LIMITS.name), role: line(role, SPOT_LIMITS.role), tag: line(tag, SPOT_LIMITS.tag), text: "" });
