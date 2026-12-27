/**
 * Shared inline styles for the email templates, in the brand's ink and paper (`DESIGN.md`): mail clients read no stylesheet,
 * and no CSS variable.
 *
 * Split out of `base-email.tsx` so that file exports only components.
 *
 * Every colour comes from {@link palette}, in a light and a dark set. The inline styles carry the light set, which is what a
 * client that ignores the `<style>` block shows. `dark-mode.ts` writes the dark set from the same table as a media query over
 * the classes named here, so the two cannot drift apart and one test holds both to the contrast the text needs.
 */
export const palette = {
    dark: {
        action: "#f4f4f2",
        band: "#1d2024",
        code: "#1d2024",
        ink: "#f4f4f2",
        line: "#2a2c30",
        onAction: "#0e0f11",
        onBand: "#ffffff",
        page: "#0e0f11",
        quiet: "#a6a8ad",
    },
    light: {
        action: "#0e0f11",
        band: "#0e0f11",
        code: "#ffffff",
        ink: "#0e0f11",
        line: "#dcdcd9",
        onAction: "#ffffff",
        onBand: "#ffffff",
        page: "#f4f4f2",
        quiet: "#5c5d61",
    },
} as const;

/** The classes the dark `<style>` block recolours. Each one is also coloured inline, for the clients that ignore the block. */
export const classes = {
    action: "em-action",
    band: "em-band",
    brand: "em-brand",
    code: "em-code",
    ink: "em-ink",
    line: "em-line",
    page: "em-page",
    quiet: "em-quiet",
} as const;

const { light } = palette;
const FONT =
    "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Hiragino Sans', 'Noto Sans CJK JP', 'Microsoft YaHei', sans-serif";

export const styles = {
    action: {
        backgroundColor: light.action,
        borderRadius: "8px",
        color: light.onAction,
        fontFamily: FONT,
        fontSize: "16px",
        fontWeight: "600",
        padding: "13px 20px",
    },
    band: {
        backgroundColor: light.band,
    },
    bandInner: {
        margin: "0 auto",
        maxWidth: "560px",
        padding: "18px 24px",
    },
    brand: {
        color: light.onBand,
        fontFamily: FONT,
        fontSize: "20px",
        fontWeight: "600",
        letterSpacing: "-0.6px",
        lineHeight: "24px",
        margin: "0",
    },
    code: {
        backgroundColor: light.code,
        borderRadius: "8px",
        color: light.ink,
        display: "inline-block",
        fontFamily: "'Geist Mono', Menlo, Consolas, monospace",
        fontSize: "28px",
        letterSpacing: "4px",
        padding: "14px 20px",
    },
    container: {
        margin: "0 auto",
        maxWidth: "560px",
        padding: "8px 24px 40px",
    },
    footer: {
        borderTop: `1px solid ${light.line}`,
        color: light.quiet,
        fontFamily: FONT,
        fontSize: "14px",
        lineHeight: "22px",
        marginBottom: "0",
        marginTop: "40px",
        paddingTop: "20px",
    },
    h1: {
        color: light.ink,
        fontFamily: FONT,
        fontSize: "32px",
        fontWeight: "600",
        letterSpacing: "-1.2px",
        lineHeight: "36px",
        margin: "32px 0 16px",
    },
    link: {
        color: light.ink,
        textDecoration: "underline",
    },
    list: {
        color: light.ink,
        fontFamily: FONT,
        fontSize: "16px",
        lineHeight: "26px",
        margin: "0 0 16px",
        paddingLeft: "20px",
    },
    main: {
        backgroundColor: light.page,
        // The band reaches the edges: a client's own page margin would frame it.
        margin: "0",
    },
    mark: {
        display: "inline-block",
        marginRight: "10px",
        verticalAlign: "middle",
    },
    quiet: {
        color: light.quiet,
        fontFamily: FONT,
        fontSize: "14px",
        lineHeight: "22px",
        margin: "16px 0 0",
    },
    text: {
        color: light.ink,
        fontFamily: FONT,
        fontSize: "16px",
        lineHeight: "26px",
        margin: "0 0 16px",
    },
};
