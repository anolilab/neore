import type { GoAction } from "../channels";
import type { PanelView } from "../panel";
import type { SiteAnswer } from "../questions";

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
    onChanged: (handler: () => void) => void;
    onFind: (handler: () => void) => void;
    onFocusAddress: (handler: () => void) => void;
    openExternally: (id: string) => Promise<void>;
    /** The panel's width while its edge is dragged; `isDone` when the person let go, and it is kept. */
    resize: (width: number, isDone: boolean) => Promise<void>;
    /** Takes back the camera and microphone from the site in this tab. */
    revokeAccess: (id: string) => Promise<void>;
    /** The room the controls need for what they show now. */
    setHeight: (height: number) => Promise<void>;
    view: () => Promise<PanelView>;
}
