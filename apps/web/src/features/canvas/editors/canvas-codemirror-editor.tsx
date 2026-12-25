"use client";

/**
 * Canvas CodeMirror Editor - Full-featured code editor with syntax highlighting.
 * Uses CodeMirror 6 via `@uiw/react-codemirror` for interactive editing.
 */

import { oneDark } from "@codemirror/theme-one-dark";
import cn from "@neore/ui/utils/cn";
import type { Extension } from "@uiw/react-codemirror";
import CodeMirror, { EditorView } from "@uiw/react-codemirror";
import { useTheme } from "next-themes";
import type { FC } from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import loadLanguageExtension from "../lib/codemirror-languages";
import type { LineSelection } from "./selection-lines";
import { selectedLines } from "./selection-lines";

interface CanvasCodemirrorEditorProps {
    className?: string;
    content: string;
    /** The accessible name of a read-only editor's text area. With it, the text area is also made focusable, so it can be scrolled and read by keyboard. */
    label?: string;
    language: string;
    onSave?: (content: string) => void;

    /**
     * Called with the lines selected (whole, see `selectedLines`) each time the selection changes, and with null once it is a caret or
     * the text changes. For a read-only editor it also makes the text take a caret, so a selection can be made from the keyboard; it
     * stays read-only and asks for no on-screen keyboard.
     */
    onSelectionLines?: (selection: LineSelection | null) => void;
    readOnly?: boolean;
    /** Lines to select and bring to the middle, as whole lines; past the end, the last ones. Again for each new object. */
    showLines?: { from: number; to: number };
}

const AUTOSAVE_DEBOUNCE_MS = 1500;
/** The most characters a reported selection carries text for (`selectedLines`): more than a quote can hold, so none is read. */
const SELECTION_MAX_CHARS = 8192;

const CanvasCodemirrorEditor: FC<CanvasCodemirrorEditorProps> = memo(
    ({ className, content, label, language, onSave, onSelectionLines, readOnly = false, showLines }) => {
        const { resolvedTheme } = useTheme();
        const isDark = resolvedTheme === "dark";
        const [langExtension, setLangExtension] = useState<Extension | null>(null);
        const debounceRef = useRef<ReturnType<typeof setTimeout>>(null);
        // The save travels with its edit: a flush after a document switch must not reach another document.
        const pendingRef = useRef<{ content: string; save: (content: string) => void } | null>(null);

        // The latest callback, so the listener below is made once and a new function each render does not rebuild the editor's extensions.
        const selectionReference = useRef(onSelectionLines);

        useEffect(() => {
            selectionReference.current = onSelectionLines;
        }, [onSelectionLines]);

        const selectable = onSelectionLines !== undefined;
        const [selectionListener] = useState(() =>
            EditorView.updateListener.of((update) => {
                if (update.selectionSet || update.docChanged) {
                    selectionReference.current?.(selectedLines(update.state, SELECTION_MAX_CHARS));
                }
            }),
        );

        // Load language extension dynamically
        useEffect(() => {
            let isCancelled = false;

            loadLanguageExtension(language)
                .then((extension) => {
                    if (!isCancelled) {
                        setLangExtension(extension);
                    }

                    return extension;
                })
                .catch(() => {
                    // Grammar failed to load — the editor stays unhighlighted.
                });

            return () => {
                isCancelled = true;
            };
        }, [language]);

        // Flush a pending save on unmount
        useEffect(
            () => () => {
                const pending = pendingRef.current;

                if (!pending) {
                    return;
                }

                clearTimeout(debounceRef.current ?? undefined);
                pendingRef.current = null;
                pending.save(pending.content);
            },
            [],
        );

        const handleChange = useCallback(
            (value: string) => {
                if (!onSave) {
                    return;
                }

                if (debounceRef.current) {
                    clearTimeout(debounceRef.current);
                }

                pendingRef.current = { content: value, save: onSave };
                debounceRef.current = setTimeout(() => {
                    debounceRef.current = null;
                    pendingRef.current = null;
                    onSave(value);
                }, AUTOSAVE_DEBOUNCE_MS);
            },
            [onSave],
        );

        const [view, setView] = useState<EditorView | null>(null);

        useEffect(() => {
            if (view === null || showLines === undefined) {
                return;
            }

            const { doc } = view.state;
            const from = doc.line(Math.min(Math.max(showLines.from, 1), doc.lines));
            const to = doc.line(Math.min(Math.max(showLines.to, showLines.from, 1), doc.lines));

            view.dispatch({
                effects: EditorView.scrollIntoView(from.from, { y: "center" }),
                selection: { anchor: from.from, head: to.to },
            });
        }, [showLines, view]);

        const extensions: Extension[] = [];

        if (langExtension) {
            extensions.push(langExtension);
        }

        if (isDark) {
            extensions.push(oneDark);
        }

        // A read-only editor is not editable, so its text would not take focus: a named one is given a place in the tab order, so it can be
        // scrolled and read by keyboard.
        if (readOnly && label !== undefined) {
            extensions.push(EditorView.contentAttributes.of({ "aria-label": label, "aria-readonly": "true", tabindex: "0" }));
        }

        if (selectable) {
            extensions.push(selectionListener);
        }

        // A text that can be selected from the keyboard takes a caret, so it is editable to the browser; the state stays read-only, and
        // `inputmode` keeps a touch screen's keyboard away.
        if (selectable && readOnly) {
            extensions.push(EditorView.contentAttributes.of({ inputmode: "none" }));
        }

        return (
            <div className={cn("flex h-full w-full flex-col", className)}>
                <CodeMirror
                    basicSetup={{
                        foldGutter: !readOnly,
                        highlightActiveLine: !readOnly,
                        highlightSelectionMatches: !readOnly,
                        lineNumbers: true,
                        searchKeymap: true,
                    }}
                    className="flex-1 text-sm"
                    editable={!readOnly || selectable}
                    extensions={extensions}
                    height="100%"
                    indentWithTab={!readOnly}
                    onChange={handleChange}
                    onCreateEditor={setView}
                    readOnly={readOnly && selectable}
                    theme={isDark ? "dark" : "light"}
                    value={content}
                    width="100%"
                />
            </div>
        );
    },
);

CanvasCodemirrorEditor.displayName = "CanvasCodemirrorEditor";

export default CanvasCodemirrorEditor;
