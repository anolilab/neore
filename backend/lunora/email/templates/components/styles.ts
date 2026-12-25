/**
 * Shared inline styles for the email templates, in the brand's ink and paper (`DESIGN.md`): mail clients read no stylesheet,
 * and no CSS variable.
 *
 * Split out of `base-email.tsx` so that file exports only components.
 */
const INK = "#0e0f11";
const QUIET = "#5c5d61";
const FONT = "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

export const styles = {
    action: {
        backgroundColor: INK,
        borderRadius: "8px",
        color: "#ffffff",
        fontFamily: FONT,
        fontSize: "16px",
        fontWeight: "600",
        padding: "13px 20px",
    },
    code: {
        backgroundColor: "#ffffff",
        borderRadius: "8px",
        color: INK,
        display: "inline-block",
        fontFamily: "'Geist Mono', Menlo, Consolas, monospace",
        fontSize: "28px",
        letterSpacing: "4px",
        padding: "14px 20px",
    },
    container: {
        margin: "0 auto",
        maxWidth: "560px",
        padding: "32px 24px 40px",
    },
    footer: {
        borderTop: "1px solid #dcdcd9",
        color: QUIET,
        fontFamily: FONT,
        fontSize: "14px",
        lineHeight: "22px",
        marginBottom: "0",
        marginTop: "40px",
        paddingTop: "20px",
    },
    h1: {
        color: INK,
        fontFamily: FONT,
        fontSize: "32px",
        fontWeight: "600",
        letterSpacing: "-1.2px",
        lineHeight: "36px",
        margin: "40px 0 16px",
    },
    link: {
        color: INK,
        textDecoration: "underline",
    },
    list: {
        color: INK,
        fontFamily: FONT,
        fontSize: "16px",
        lineHeight: "26px",
        margin: "0 0 16px",
        paddingLeft: "20px",
    },
    main: {
        backgroundColor: "#f4f4f2",
    },
    name: {
        color: INK,
        fontFamily: FONT,
        fontSize: "20px",
        fontWeight: "600",
        letterSpacing: "-0.6px",
        margin: "0",
    },
    quiet: {
        color: QUIET,
        fontFamily: FONT,
        fontSize: "14px",
        lineHeight: "22px",
        margin: "16px 0 0",
    },
    text: {
        color: INK,
        fontFamily: FONT,
        fontSize: "16px",
        lineHeight: "26px",
        margin: "0 0 16px",
    },
};
