import type { GoAction } from "../channels";
import type { PanelView } from "../panel";
import type { SiteAnswer } from "../questions";

/** Pointing at the page, as the controls show it. */
export interface PointingView {
    /** On, or on its way. */
    isActive: boolean;
    /** The button is there and can be pressed: the site takes notes, and the tab shows a page with a web address. */
    isAvailable: boolean;
    /** The keys of the page on screen are held back until a press in it. */
    isHeld: boolean;
    isSending: boolean;
    /** The button is there at all: the site takes notes. */
    isSupported: boolean;
    /** On its way: it may wait for an agent's call to end, and our view is not over the page yet. */
    isWaiting: boolean;
    message: string;
    /** How many notes wait. */
    notes: number;
}

export type ControlsView = PanelView & { pointing: PointingView };

/** What the controls page's preload exposes as `window.neoreBrowser`. */
export interface BrowserControlsApi {
    activateTab: (id: string) => Promise<void>;
    /** Answers what a page asked. A question that is gone meanwhile takes no answer. */
    answer: (tabId: string, questionId: string, answer: SiteAnswer) => Promise<void>;
    closePanel: () => Promise<void>;
    closeTab: (id: string) => Promise<void>;
    /** Takes back that the address in this tab may be opened in spite of its certificate. */
    distrust: (id: string) => Promise<void>;
    /** Searches the page; an empty text ends the search. */
    find: (id: string, text: string, forward: boolean) => Promise<void>;
    go: (id: string, action: GoAction) => Promise<void>;
    /** Takes an agent's tab over, or gives it back. */
    hold: (id: string, isHeld: boolean) => Promise<void>;
    /** Opens what was typed. `false` when it is not a web address; nothing is sent anywhere then. */
    navigate: (id: string, text: string) => Promise<boolean>;
    newTab: () => Promise<void>;
    notesDiscard: () => Promise<void>;
    /** Puts the waiting notes in the message box. */
    notesHandOver: () => Promise<void>;
    onChanged: (handler: () => void) => void;
    onDropKeyboard: (handler: () => void) => void;
    onFind: (handler: () => void) => void;
    onFocusAddress: (handler: () => void) => void;
    openExternally: (id: string) => Promise<void>;
    /** Turns pointing at the page on or off. */
    point: (isOn: boolean) => Promise<void>;
    /** The panel's width while its edge is dragged; `isDone` when the person let go, and it is kept. */
    resize: (width: number, isDone: boolean) => Promise<void>;
    /** Takes back the camera and microphone from the site in this tab. */
    revokeAccess: (id: string) => Promise<void>;
    /** The room the controls need for what they show now. */
    setHeight: (height: number) => Promise<void>;
    view: () => Promise<ControlsView>;
}
