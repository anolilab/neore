"use client";

import type { FC } from "react";
import { useEffect } from "react";

import KnowledgeUploadList from "@/features/knowledge/components/knowledge-upload-list";
import type { LargeKnowledgeUpload } from "@/features/knowledge/stores/large-knowledge-upload-store";
import { showUploadsInPage } from "@/features/knowledge/stores/large-knowledge-upload-store";

/** The large files being sent, as the Knowledge base page lists them. While it is on screen, no toast says the same. */
const KnowledgeUploadProgress: FC<{ uploads: ReadonlyArray<LargeKnowledgeUpload> }> = ({ uploads }) => {
    useEffect(() => showUploadsInPage(), []);

    return <KnowledgeUploadList className="mt-2" uploads={uploads} />;
};

export default KnowledgeUploadProgress;
