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
/** The most the controls may take when they ask the person something. */
const MAX_CONTROLS_HEIGHT = 420;

export const clampPanelWidth = (wanted: number, window: Size): number => Math.round(Math.max(MIN_PANEL_WIDTH, Math.min(wanted, window.width - MIN_SITE_WIDTH)));

/** `controlsHeight` is what the controls need for what they show now. */
export const panelLayout = (window: Size, wanted: number, controlsHeight: number = CONTROLS_HEIGHT): { controls: Box; page: Box; site: Size } => {
    const width = Math.min(clampPanelWidth(wanted, window), window.width);
    const x = window.width - width;
    const controls = Math.min(window.height, Math.max(CONTROLS_HEIGHT, Math.min(controlsHeight, MAX_CONTROLS_HEIGHT)));

    return {
        controls: { height: controls, width, x, y: 0 },
        page: { height: window.height - controls, width, x, y: controls },
        // A window too narrow for both keeps a usable site under the panel instead of a sliver beside it.
        site: { height: window.height, width: Math.max(MIN_PANEL_WIDTH, x) },
    };
};
