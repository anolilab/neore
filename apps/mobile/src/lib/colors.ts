/** The brand's ink and paper (`DESIGN.md`), for screens that draw on a light ground. Colour means a state, never decoration. */
export const COLORS = {
    /** The edge of a control: at least 3:1 on paper, unlike `line`. */
    edge: "#767676",
    error: "#b00020",
    /** Text, and the fill of the main button. */
    ink: "#0e0f11",
    /** A hairline between things. */
    line: "#dcdcd9",
    /** The label on ink, and a raised panel. */
    paper: "#ffffff",
    quiet: "#5c5d61",
} as const;
