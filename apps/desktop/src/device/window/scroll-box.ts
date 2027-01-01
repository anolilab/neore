/**
 * The scrolling blocks a person reads before they allow something. macOS draws no scroll bar, so a command with sixty blank lines before its
 * second half would look like its first half alone: a line under the block says that there is more, and the Allow buttons carry it as part of
 * their description.
 */
import { element } from "./dom";

/** Whether all of the block is on screen. One that is not drawn has no height, and says nothing about its text: no. */
const showsAll = (box: HTMLElement): boolean =>
    // Heights are rounded, so one pixel over is not a hidden line.
    box.clientHeight > 0 && box.scrollHeight - box.clientHeight <= 1 && box.scrollWidth - box.clientWidth <= 1;

const LAST_NEWLINE = /\n$/u;

const noteText = (text: string): string => {
    const lines = text.replace(LAST_NEWLINE, "").split("\n").length;

    return `${lines > 1 ? `${String(lines)} lines` : "Too long to show at once"}. Scroll to read all of it.`;
};

const DESCRIBED_BY = "aria-describedby";

/** Adds one line to what describes a button, or takes it away, and leaves the others. */
export const describeWith = (button: HTMLElement, id: string, isDescribed: boolean): void => {
    const others = (button.getAttribute(DESCRIBED_BY) ?? "").split(" ").filter((other) => other !== "" && other !== id);
    const ids = isDescribed ? [...others, id] : others;

    button.setAttribute(DESCRIBED_BY, ids.join(" "));

    if (ids.length === 0) {
        button.removeAttribute(DESCRIBED_BY);
    }
};

const created = { count: 0 };

export interface ScrollBox {
    /** Measures again: for a block that was given another text, which can leave its own size as it was. */
    measure: () => void;
    /** Goes right after the block. It shows until a measurement says that everything fits. */
    note: HTMLElement;
}

/** Makes `box` a named region that is scrolled by keyboard, with its line and the buttons (`allows`) that carry it. */
export const scrollBox = (box: HTMLElement, label: string, allows: ReadonlyArray<HTMLElement>): ScrollBox => {
    const note = element("p", undefined, "cut-note");

    created.count += 1;
    note.id = `cut-note-${String(created.count)}`;
    box.setAttribute("tabindex", "0");
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", label);

    const measure = (): void => {
        const text = box.textContent ?? "";
        const isCut = text !== "" && !showsAll(box);

        note.hidden = !isCut;
        note.textContent = noteText(text);

        for (const allow of allows) {
            describeWith(allow, note.id, isCut);
        }
    };

    measure();
    // The block is often filled before it is on the page. The observer tells when it gets a size and when that changes; a closed `details` tells
    // it nothing, and is measured in the next frame.
    new ResizeObserver(measure).observe(box);
    requestAnimationFrame(measure);

    return { measure, note };
};
