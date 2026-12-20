/** Small helpers the review panels of the device window share. Text goes in with `textContent` only. */

export const $ = <Element extends HTMLElement = HTMLElement>(id: string): Element => {
    const element = document.querySelector<Element>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

export const element = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text?: string, className?: string): HTMLElementTagNameMap[Tag] => {
    const created = document.createElement(tag);

    if (text !== undefined) {
        created.textContent = text;
    }

    if (className !== undefined) {
        created.className = className;
    }

    return created;
};

/** Electron prefixes a rejected invoke with this; the reason follows. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:Error: )?/u;

/** What an error from a local channel says, without Electron's prefix. */
export const ipcMessage = (error: unknown): string => String(error instanceof Error ? error.message : error).replace(IPC_PREFIX, "");
