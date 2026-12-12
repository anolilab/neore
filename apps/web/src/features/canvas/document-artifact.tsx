"use client";

/**
 * DocumentArtifact - Web app container.
 * Wires canvas state (open/active) and cRPC sheet content into the shared chat-ui component.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import DocumentArtifactUI from "@neore/chat-ui/chat/document-artifact";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { memo, use, useCallback, useEffect, useRef } from "react";

import { ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import { useCanvasState } from "@/features/chat/core/stores/chat-ui-store";
import { useSplitViewMountedStore } from "@/features/chat/split/composer-drafts";
import { findTab } from "@/features/chat/split/split-layout";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
import { trackEvent } from "@/lib/analytics";
import { useCRPC } from "@/lib/lunora/crpc";
import { showWarning } from "@/lib/toast";

import preloadCodemirrorEditor from "./canvas-preload";

interface DocumentArtifactProps {
    className?: string;
    documentId: string;
    kind: "code" | "design" | "image" | "sheet" | "text";
    language?: string;
    /** The thread the document was made in, carried on its reference: the canvas opens it in that chat. */
    threadId?: string;
    title: string;
    version: number;
}

const DocumentArtifact: FC<DocumentArtifactProps> = memo(({ className, documentId, kind, language, threadId: threadIdOnReference, title, version }) => {
    const { activeDocumentId, openCanvas } = useCanvasState();
    const { t } = useLingui();
    const crpc = useCRPC();
    // Read without throwing, so the card also renders where no chat provider is mounted. The panel shows only in the chat that opened it.
    // The thread on the reference comes first: a card with no chat provider mounted still opens its document in the chat it was made in.
    const threadId = threadIdOnReference ?? use(ChatThreadContext)?.threadId;
    const onOpen = useCallback(
        (id: string) => {
            if (!openCanvas(id, threadId)) {
                showWarning(t`Close the document open in another chat to view this one.`);

                return;
            }

            // In split view the document's pane takes focus, so the panel shows the document, as a PDF thumbnail's pane does.
            // Only an open pane is focused: `open` would add the chat as a new pane.
            const { layout, dispatch } = useSplitLayoutStore.getState();
            const place = threadId === undefined ? undefined : findTab(layout, threadId);

            if (useSplitViewMountedStore.getState().mounted && place !== undefined) {
                dispatch({ pane: place.pane, tab: place.tab, type: "activateTab" });
            }
        },
        [openCanvas, t, threadId],
    );

    // Track artifact creation once (when first rendered at version 1)
    const trackedRef = useRef(false);

    useEffect(() => {
        if (version !== 1 || trackedRef.current) {
            return;
        }

        trackedRef.current = true;
        trackEvent("artifact_created", { kind });
    }, [version, kind]);

    const { data: document } = useQuery({
        ...crpc.agent.documents.getDocument.queryOptions({
            documentId: documentId as Id<"documents">,
            threadId: (threadId || undefined) as Id<"threads"> | undefined,
        }),
        enabled: kind === "sheet",
    });

    return (
        <DocumentArtifactUI
            className={className}
            documentId={documentId}
            isActive={activeDocumentId === documentId}
            kind={kind}
            language={language}
            onOpen={onOpen}
            onPreload={preloadCodemirrorEditor}
            sheetContent={kind === "sheet" ? document?.content : undefined}
            title={title}
            version={version}
        />
    );
});

DocumentArtifact.displayName = "DocumentArtifact";
export default DocumentArtifact;
