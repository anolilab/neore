import env from "@/lib/env";

/**
 * Entering a shared preview (`services/preview-relay`): the page of a dev server on another computer of the person's own, on a domain that serves nothing
 * else. The relay lets a browser in for a ticket (30 seconds, once) that this app posts to it as a form. Never in an address, where it would be kept,
 * and never with `fetch`, whose answer could not become the page of a frame or a tab.
 */

/** The relay's domain in this build; `undefined` where there is none, and then nothing of the feature is shown or asked for. */
export const PREVIEW_DOMAIN: string | undefined = env.VITE_PREVIEW_DOMAIN;

const SHARE_LABEL = /^[a-z2-7]{26}$/u;

/** Whether the backend named the entry of a share on this build's own domain. The page's content policy refuses any other as well. */
export const isPreviewEntry = (action: string, domain: string | undefined = PREVIEW_DOMAIN): boolean => {
    const url = URL.parse(action);

    if (url === null || domain === undefined) {
        return false;
    }

    const share = url.hostname.split(".", 1)[0] ?? "";

    return action === `https://${share}.${domain}/__neore/enter` && SHARE_LABEL.test(share);
};

/**
 * The relay takes a ticket only with this app's `Origin`, which a browser writes as `null` for a page that names no referrer: a chat reached inside the app
 * from a bearer address (`lib/snapshot-link.ts`) is one. From here on the page names its origin and never a path; a page that needs more says so again itself.
 */
const nameOrigin = (): void => {
    const meta = document.createElement("meta");

    meta.name = "referrer";
    meta.content = "strict-origin";
    document.head.appendChild(meta);
    meta.remove();
};

/** Posts the ticket into the frame or the tab of that name. The form is gone again at once, and the ticket with it: it is never part of what React draws. */
export const enterPreview = ({ action, ticket }: { action: string; ticket: string }, target: string): void => {
    const form = document.createElement("form");
    const field = document.createElement("input");

    form.action = action;
    form.hidden = true;
    form.method = "post";
    form.target = target;
    field.name = "ticket";
    field.type = "hidden";
    field.value = ticket;
    form.appendChild(field);
    document.body.appendChild(form);
    nameOrigin();

    try {
        form.submit();
    } finally {
        form.remove();
    }
};

/**
 * Opens the empty tab a preview goes into. While the click is being handled: a browser blocks a tab that is opened after waiting for the ticket.
 * `undefined` when it was blocked anyway. The tab is cut off from this page before anything is loaded into it, because the page that comes is not ours and
 * could otherwise send this one elsewhere.
 */
export const openPreviewTab = (name: string): Window | undefined => {
    const tab = globalThis.open("", name);

    if (tab === null) {
        return undefined;
    }

    tab.opener = null;

    return tab;
};
