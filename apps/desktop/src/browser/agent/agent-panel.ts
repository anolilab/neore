/**
 * The panel as an agent sees it: its own tabs only. The person's tab, and the driver that pointing makes for it (`pointing/`), are never among
 * them, whatever a call names.
 */
import type { BrowserPanel } from "../panel.js";
import type { PageView } from "../page-view.js";
import type { AgentPanel, AgentTab } from "./agent-browser.js";

export const agentPanel = (
    panel: BrowserPanel,
    options: {
        /** Opens the panel in the window there is; false where it may not be. */
        mayShow: () => boolean;
        tabOf: (id: string, page: PageView) => AgentTab;
    },
): AgentPanel => {
    return {
        mark: (id, mark) => panel.markAgent(id, mark),
        peek: (id) => {
            const page = panel.peekAgent(id);

            return page === undefined ? undefined : options.tabOf(id, page);
        },
        show: (id, profile) => {
            const shown = options.mayShow() ? panel.agentTab(id, profile) : undefined;

            return shown === undefined ? undefined : options.tabOf(shown.id, shown.page);
        },
    };
};
