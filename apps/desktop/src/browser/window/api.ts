import type { GoAction } from "../channels";
import type { PanelView } from "../panel";

/** What the controls page's preload exposes as `window.neoreBrowser`. */
export interface BrowserControlsApi {
    activateTab: (id: string) => Promise<void>;
    closePanel: () => Promise<void>;
    closeTab: (id: string) => Promise<void>;
    go: (id: string, action: GoAction) => Promise<void>;
    /** Opens what was typed. `false` when it is not a web address; nothing is sent anywhere then. */
    navigate: (id: string, text: string) => Promise<boolean>;
    newTab: () => Promise<void>;
    onChanged: (handler: () => void) => void;
    onFocusAddress: (handler: () => void) => void;
    openExternally: (id: string) => Promise<void>;
    /** The panel's width while its edge is dragged; `isDone` when the person let go, and it is kept. */
    resize: (width: number, isDone: boolean) => Promise<void>;
    view: () => Promise<PanelView>;
}
