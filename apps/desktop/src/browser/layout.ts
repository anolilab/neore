/** Where the panel, its own controls and the site go in the main window. Pure: sizes in, rectangles out. */
export interface Size {
    height: number;
    width: number;
}

export interface Box extends Size {
    x: number;
    y: number;
}

export const DEFAULT_PANEL_WIDTH = 520;
export const MIN_PANEL_WIDTH = 320;
/** The site keeps at least this much, unless the window is too narrow for both. */
export const MIN_SITE_WIDTH = 420;
/** The tab row and the address row. */
export const CONTROLS_HEIGHT = 84;

export const clampPanelWidth = (wanted: number, window: Size): number =>
    Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(wanted, window.width - MIN_SITE_WIDTH)));

export const panelLayout = (window: Size, wanted: number): { controls: Box; page: Box; site: Size } => {
    const width = Math.min(clampPanelWidth(wanted, window), window.width);
    const x = window.width - width;

    return {
        controls: { height: Math.min(CONTROLS_HEIGHT, window.height), width, x, y: 0 },
        page: { height: Math.max(0, window.height - CONTROLS_HEIGHT), width, x, y: CONTROLS_HEIGHT },
        // A window too narrow for both keeps a usable site under the panel instead of a sliver beside it.
        site: { height: window.height, width: Math.max(MIN_PANEL_WIDTH, x) },
    };
};
