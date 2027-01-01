import { createContext, useMemo, useSyncExternalStore } from "react";

/**
 * The user's code-highlight and Mermaid theme choice, read by the Streamdown
 * renderers (`@neore/chat-ui`'s message text).
 *
 * A tiny external store rather than props or a provider, so the chat
 * primitives stay free of app state and the app needs no extra wrapper: the
 * web app pushes its Appearance settings in with `setStreamdownAppearance`,
 * and anything else (SSR, the extension) keeps the defaults below.
 *
 * `shikiTheme` holds theme NAMES only, which `code-highlighter` resolves to its own
 * palettes (the prop keeps Streamdown's name for it). `mermaidTheme` goes into the Mermaid config
 * Streamdown passes to the lazily loaded plugin (`use-streamdown-plugins`), so
 * nothing here imports Mermaid.
 */
export type StreamdownAppearance = {
    /** Long code blocks scroll inside a 24-line cap with an expand toggle. */
    capLongCodeBlocks: boolean;
    /** Line numbers in chat code blocks. */
    codeLineNumbers: boolean;
    mermaidTheme: string;
    /** `[light, dark]`, Streamdown's `shikiTheme` order. */
    shikiTheme: [string, string];
};

export const DEFAULT_STREAMDOWN_APPEARANCE: StreamdownAppearance = {
    capLongCodeBlocks: true,
    codeLineNumbers: false,
    mermaidTheme: "default",
    // `[light, dark]`: the light palette for light mode. The reverse put a dark palette on a light page (and the light one on dark).
    shikiTheme: ["min-light", "poimandres"],
};

/**
 * `false` around text whose code blocks are never cut, whatever the person chose: a box that scrolls as a whole, where a block of its own height would be a
 * second thing to scroll.
 */
export const CapCodeBlocksContext = createContext(true);

// Held on an object so the setter mutates a property rather than rebinding a module-level `let`.
const store: { current: StreamdownAppearance; listeners: Set<() => void> } = {
    current: DEFAULT_STREAMDOWN_APPEARANCE,
    listeners: new Set(),
};

/**
 * Replaces the appearance. A no-op when nothing changed, so the snapshot keeps
 * its identity and memoized renderers (and Streamdown's own `shikiTheme ===`
 * comparison) are not disturbed. Pass stable `shikiTheme` tuples.
 */
export const setStreamdownAppearance = (next: StreamdownAppearance): void => {
    const { current } = store;

    if (
        current.mermaidTheme === next.mermaidTheme &&
        current.shikiTheme === next.shikiTheme &&
        current.capLongCodeBlocks === next.capLongCodeBlocks &&
        current.codeLineNumbers === next.codeLineNumbers
    ) {
        return;
    }

    store.current = next;

    for (const listener of store.listeners) {
        listener();
    }
};

const subscribe = (listener: () => void): (() => void) => {
    store.listeners.add(listener);

    return () => {
        store.listeners.delete(listener);
    };
};

const getSnapshot = (): StreamdownAppearance => store.current;

const getServerSnapshot = (): StreamdownAppearance => DEFAULT_STREAMDOWN_APPEARANCE;

/** What Streamdown's `mermaid` prop takes: the user's diagram theme. */
export type StreamdownMermaidConfig = { config: { theme: string } };

/**
 * The appearance plus the Mermaid config built from it. The config keeps its
 * identity until the theme changes, so every Streamdown that takes it (the
 * chat text, the Mermaid file preview) re-renders its diagrams only then.
 */
const useStreamdownAppearance = (): StreamdownAppearance & { mermaid: StreamdownMermaidConfig } => {
    const appearance = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
    const { mermaidTheme } = appearance;
    const mermaid = useMemo<StreamdownMermaidConfig>(() => {
        return { config: { theme: mermaidTheme } };
    }, [mermaidTheme]);

    return useMemo(() => {
        return { ...appearance, mermaid };
    }, [appearance, mermaid]);
};

export default useStreamdownAppearance;
