"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { KNOWLEDGE_JOBS_FLAG } from "@neore/backend/document-limits";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from "@neore/ui/components/alert-dialog";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { formatFileSize } from "@neore/ui/components/file-renderers/file-type-utilities";
import cn from "@neore/ui/utils/cn";
import { BookOpenIcon, CircleNotchIcon, FileTextIcon, GlobeIcon, TrashIcon, UploadSimpleIcon } from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { useDropzone } from "react-dropzone";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useAuthActiveOrganization } from "@/features/auth/hooks/use-auth-session";
import type { CollectionScope, CollectionView } from "@/features/knowledge/components/collection-picker";
import { CollectionPicker, MoveToCollection } from "@/features/knowledge/components/collection-picker";
import KnowledgeImportActions from "@/features/knowledge/components/knowledge-import-actions";
import useLargeKnowledgeUploads from "@/features/knowledge/hooks/use-large-knowledge-uploads";
import { KNOWLEDGE_ACCEPT, knowledgeDropLimit, knowledgeFormats, MAX_DOCUMENT_BYTES } from "@/features/knowledge/lib/documents";
import { knowledgeErrorKind } from "@/features/knowledge/lib/import-batch-error";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC, useLunoraActionOptions } from "@/lib/lunora/crpc";
import { uploadContentType } from "@/lib/upload/upload-accept";
import { UploadFailedError } from "@/lib/upload/upload-error";
import { uploadFile } from "@/lib/upload/upload-file";

import { KnowledgeFileAnnouncement, KnowledgeFileJobActions, KnowledgeFileProgress } from "./knowledge-file-reading";
import KnowledgeUploadProgress from "./knowledge-upload-progress";

// Opened on demand only.
const CollectionDialog = lazy(() => import("@/features/knowledge/components/collection-dialog"));

type ListedFile = ReturnOf<typeof api.knowledge.functions.listFiles>[number];

const STATUS_COLORS: Record<string, string> = {
    failed: "bg-destructive/10 text-destructive",
    indexed: "bg-success/10 text-success-foreground",
    pending: "bg-warning/10 text-warning-foreground",
    processing: "bg-info/10 text-info-foreground",
};

/** What a row shows: the fields both an own file and a shared collection's file carry, and those only an own one does. */
type FileRow = Partial<Pick<ListedFile, "collectionId" | "documentJob" | "error" | "ingestProgress" | "summary">> &
    Pick<ListedFile, "_id" | "chunkCount" | "mimeType" | "name" | "relativePath" | "size" | "sourceUrl" | "status">;

/** The upload route refused the create of a file over 5 MB: no room for it, or nothing here can read it. The TUS client keeps no more. */
const isRefusedLargeFile = (file: File, error: unknown): boolean =>
    file.size > MAX_DOCUMENT_BYTES && error instanceof UploadFailedError && error.reason === "too-large";

const isStopped = (file: FileRow): boolean => file.status === "failed" && file.ingestProgress?.stopped === true;

const KnowledgeBaseSettings: FC = () => {
    const { i18n, t } = useLingui();
    const formats = knowledgeFormats(i18n.locale);
    const crpc = useCRPC();
    // Sharing a collection goes to the ACTIVE organization, the one the server proves.
    const { data: activeOrganization } = useAuthActiveOrganization();
    const organizationName = activeOrganization?.name;
    // `undefined` while the flags load: neither limit is claimed then.
    const largeFilesFlag = useFeatureFlagEnabled(KNOWLEDGE_JOBS_FLAG);
    const readsLargeFiles = largeFilesFlag === true;
    const { send: sendLargeFile, uploads: largeUploads } = useLargeKnowledgeUploads();
    const [isDropUploading, setIsUploading] = useState(false);
    // A page opened again while a large file is still being sent takes no new drop either, so none is sent twice by mistake.
    const isUploading = isDropUploading || largeUploads.length > 0;
    const [isRemovingAll, setIsRemovingAll] = useState(false);
    const [scope, setScope] = useState<CollectionScope>("all");
    const [dialog, setDialog] = useState<"create" | "edit" | null>(null);

    const { data: files, refetch: refetchFiles } = useQuery(crpc.knowledge.functions.listFiles.queryOptions({}));
    const { data: collections = [], refetch: refetchCollections } = useQuery(crpc.knowledge.collections.listCollections.queryOptions({}));
    const selected: CollectionView | undefined = useMemo(() => collections.find((collection) => collection._id === scope), [collections, scope]);
    const ownSelected = selected?.isOwner ? selected._id : undefined;

    // A collection someone shared lives on its owner's shard: read through the action.
    const { mutateAsync: listCollectionFiles } = useMutation(useLunoraActionOptions(api.knowledge.collections.listCollectionFiles));
    const { data: sharedFiles } = useQuery({
        enabled: Boolean(selected && !selected.isOwner),
        queryFn: selected && !selected.isOwner ? async () => await listCollectionFiles({ collectionId: selected._id }) : skipToken,
        queryKey: ["knowledge", "shared-collection-files", selected?._id],
    });

    const { isPending: isRemoving, mutateAsync: removeFile } = useMutation({
        ...crpc.knowledge.functions.removeFile.mutationOptions(),
        onError: () => {
            toast.error(t`Failed to remove file`);
        },
        onSuccess: () => {
            void refetchFiles();
            toast.success(t`File removed from knowledge base`);
        },
    });
    const { mutateAsync: setFileCollection } = useMutation(crpc.knowledge.collections.setFileCollection.mutationOptions());
    const { isPending: isSavingCollection, mutateAsync: createCollection } = useMutation(crpc.knowledge.collections.createCollection.mutationOptions());
    const { mutateAsync: updateCollection } = useMutation(crpc.knowledge.collections.updateCollection.mutationOptions());
    const { mutateAsync: deleteCollection } = useMutation(crpc.knowledge.collections.deleteCollection.mutationOptions());

    const { mutateAsync: finalizeKnowledgeUpload } = useMutation(useLunoraActionOptions(api.knowledge.uploads.finalizeKnowledgeUpload));
    const { mutateAsync: saveVaultFile } = useMutation(useLunoraActionOptions(api.vault.functions.saveVaultFile));
    const { mutateAsync: addKnowledgeFile } = useMutation({
        ...crpc.knowledge.functions.addFile.mutationOptions(),
        onSuccess: () => {
            void refetchFiles();
        },
    });

    const refreshAll = useCallback(() => {
        void refetchFiles();
        void refetchCollections();
    }, [refetchCollections, refetchFiles]);

    const uploadSingleFile = useCallback(
        async (file: File): Promise<string | undefined> => {
            // Too large for the vault: the upload route keeps it as the knowledge file itself, and the finalize queues its reading.
            if (file.size > MAX_DOCUMENT_BYTES) {
                const filed = await sendLargeFile(file, async (largeUploadId) => {
                    await finalizeKnowledgeUpload({ collectionId: ownSelected, filename: file.name, uploadId: largeUploadId });
                    void refetchFiles();
                });

                return filed ? file.name : undefined;
            }

            // 1. Send the bytes to the upload route, as the type the name says: a browser reports a `.md` or `.odt` with none, a `.csv` as Excel
            const uploadId = await uploadFile(file, { contentType: uploadContentType(file) });

            // 2. Take the upload into the vault; its real type and size come back
            const vaultFile = await saveVaultFile({ fileName: file.name, uploadId });

            // 3. Add to knowledge base (triggers ingestion), into the selected collection
            await addKnowledgeFile({
                collectionId: ownSelected,
                mimeType: vaultFile.fileType,
                name: file.name,
                size: vaultFile.fileSize,
                vaultFileId: vaultFile.fileId,
            });

            return file.name;
        },
        [saveVaultFile, addKnowledgeFile, finalizeKnowledgeUpload, refetchFiles, sendLargeFile, ownSelected],
    );

    // The quota and the rate limit in the user's language; the server's own message is English.
    const uploadErrorText = useCallback(
        (kind: ReturnType<typeof knowledgeErrorKind>): string => {
            if (kind === "quota") {
                return t`Your knowledge base is full. Remove files to add more.`;
            }

            return kind === "rate-limited"
                ? t`You are adding documents too quickly. Wait a moment and try again.`
                : t`Failed to upload file. Please try again.`;
        },
        [t],
    );

    const onDrop = useCallback(
        async (acceptedFiles: File[]) => {
            if (acceptedFiles.length === 0) {
                return;
            }

            setIsUploading(true);

            try {
                // Each file is reported as it settles: a small one does not wait for a large one beside it.
                await Promise.all(
                    acceptedFiles.map(async (file) => {
                        const [result] = await Promise.allSettled([uploadSingleFile(file)]);

                        if (result.status === "fulfilled") {
                            // No name: its upload was cancelled, which said so at the time.
                            if (result.value !== undefined) {
                                toast.success(t`Added "${result.value}" to knowledge base`);
                            }
                        } else {
                            console.error("Knowledge base upload error:", result.reason);

                            const { name } = file;

                            toast.error(
                                isRefusedLargeFile(file, result.reason)
                                    ? t`Couldn't add "${name}": your knowledge base has no room for it, or files over 5 MB can't be read right now.`
                                    : uploadErrorText(knowledgeErrorKind(result.reason)),
                            );
                        }
                    }),
                );
            } finally {
                setIsUploading(false);
            }
        },
        [t, uploadSingleFile, uploadErrorText],
    );

    const visibleFiles: FileRow[] | undefined = useMemo(() => {
        if (selected && !selected.isOwner) {
            return sharedFiles;
        }

        if (!files) {
            return undefined;
        }

        if (scope === "all") {
            return files;
        }

        return files.filter((file: ListedFile) => (scope === "none" ? !file.collectionId : file.collectionId === scope));
    }, [files, scope, selected, sharedFiles]);

    const handleRemoveAll = useCallback(async () => {
        if (!visibleFiles || visibleFiles.length === 0) {
            return;
        }

        setIsRemovingAll(true);

        try {
            const results = await Promise.allSettled(visibleFiles.map((file) => removeFile({ fileId: file._id })));

            const failed = results.filter((r) => r.status === "rejected").length;

            if (failed > 0) {
                toast.error(t`Failed to remove ${failed} file(s)`);
            } else {
                toast.success(t`All files removed from knowledge base`);
            }
        } finally {
            setIsRemovingAll(false);
            void refetchFiles();
        }
    }, [visibleFiles, removeFile, refetchFiles, t]);

    const handleMove = useCallback(
        async (fileId: Id<"knowledgeFiles">, collectionId: Id<"knowledgeCollections"> | undefined) => {
            try {
                await setFileCollection({ collectionId, fileIds: [fileId] });
                void refetchFiles();
            } catch {
                toast.error(t`Failed to move file`);
            }
        },
        [refetchFiles, setFileCollection, t],
    );

    const handleDeleteCollection = useCallback(
        async (deleteFiles: boolean) => {
            if (!ownSelected) {
                return;
            }

            try {
                await deleteCollection({ collectionId: ownSelected, deleteFiles });
                setScope("all");
                refreshAll();
                toast.success(deleteFiles ? t`Collection and its files deleted` : t`Collection deleted; its files are now uncategorised`);
            } catch (error) {
                toast.error(error instanceof Error && error.message ? error.message : t`Failed to delete collection`);
            }
        },
        [deleteCollection, ownSelected, refreshAll, t],
    );

    const { getInputProps, getRootProps, isDragActive } = useDropzone({
        accept: KNOWLEDGE_ACCEPT,
        disabled: isUploading || Boolean(selected && !selected.isOwner),
        maxFiles: 10,
        // The vault cap the upload is saved under (`backend/lunora/vault/lib/file-constants.ts`), or the document reader's.
        maxSize: knowledgeDropLimit(readsLargeFiles),
        multiple: true,
        onDrop: (dropped) => {
            void onDrop(dropped);
        },
        onDropRejected: (fileRejections) => {
            const rejection = fileRejections[0];

            if (rejection?.errors.find(({ code }) => code === "file-too-large")) {
                if (largeFilesFlag === undefined) {
                    toast.error(t`Still checking how large a file can be. Try again in a moment.`);
                } else {
                    toast.error(largeFilesFlag ? t`File size too large. Maximum 2GB allowed.` : t`File size too large. Maximum 5MB allowed.`);
                }
            } else if (rejection?.errors.find(({ code }) => code === "file-invalid-type")) {
                toast.error(t`File type not supported. Supported: ${formats}.`);
            } else {
                toast.error(t`File upload rejected.`);
            }
        },
    });

    const totalCount = visibleFiles?.length ?? 0;
    const indexedCount = visibleFiles?.filter((file) => file.status === "indexed").length ?? 0;
    const isBusy = isRemoving || isRemovingAll;
    const readOnly = Boolean(selected && !selected.isOwner);
    const ownCollections = collections.filter((collection) => collection.isOwner);

    return (
        <SettingsCard
            description={t`Upload documents to your knowledge base and group them into collections. The AI searches them for relevant context and cites the passages it used.`}
            title={t`Knowledge base`}
        >
            <CollectionPicker
                collections={collections}
                counts={files}
                onCreate={() => setDialog("create")}
                onDelete={handleDeleteCollection}
                onEdit={() => setDialog("edit")}
                onScopeChange={setScope}
                scope={scope}
            />

            {readOnly ? (
                <div className="border-border/50 border-t py-3">
                    <p className="text-muted-foreground text-xs">{t`This collection is shared with you by a member of your organization. You can attach it to chats and projects; only its owner can change its files.`}</p>
                </div>
            ) : (
                <SettingsRow
                    control={<KnowledgeImportActions collectionId={ownSelected} onChange={refreshAll} />}
                    // The larger limit is the drop zone's alone, and stands there: folder and Notion imports stay at 5 MB.
                    description={largeFilesFlag === false ? t`${formats} — max 5MB` : formats}
                    title={t`Add documents`}
                >
                    {/* Upload zone */}
                    <div
                        {...getRootProps()}
                        className={cn(
                            "cursor-pointer rounded-lg border border-dashed px-4 py-5 text-center transition-colors",
                            isDragActive ? "border-primary bg-primary/5" : "border-border hover:border-muted-foreground/50",
                            // The border alone is dimmed: the text that says it is uploading stays readable.
                            isUploading && "border-border/50 pointer-events-none",
                        )}
                    >
                        <input {...getInputProps()} />
                        {isUploading ? (
                            <p className="text-muted-foreground flex items-center justify-center gap-2 text-sm">
                                <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                                {t`Uploading...`}
                            </p>
                        ) : (
                            <p className="text-muted-foreground flex items-center justify-center gap-2 text-sm">
                                <UploadSimpleIcon aria-hidden="true" className="size-4 shrink-0" />
                                {isDragActive ? t`Drop files here...` : t`Drag & drop files here, or click to browse`}
                            </p>
                        )}
                        {readsLargeFiles && !isUploading && <p className="text-muted-foreground mt-1 text-xs">{t`Up to 2GB a file`}</p>}
                    </div>
                    <KnowledgeUploadProgress uploads={largeUploads} />
                </SettingsRow>
            )}

            <div className="border-border/50 border-t py-3">
                {/* Stats */}
                {totalCount > 0 && (
                    <div className="mb-1 flex items-center gap-2">
                        <BookOpenIcon aria-hidden="true" className="text-muted-foreground h-4 w-4" />
                        <span className="text-muted-foreground text-xs">{t`${indexedCount} of ${totalCount} files indexed`}</span>
                    </div>
                )}

                {/* File list */}
                {visibleFiles && visibleFiles.length > 0 ? (
                    <ul className="max-h-80 overflow-y-auto" style={{ contentVisibility: "auto" }}>
                        {visibleFiles.map((file) => (
                            <li className="not-first:border-border/50 flex items-start gap-2 py-3 not-first:border-t" key={file._id as string}>
                                {file.sourceUrl ? (
                                    <GlobeIcon aria-hidden="true" className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0" />
                                ) : (
                                    <FileTextIcon aria-hidden="true" className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0" />
                                )}
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5">
                                        <span className="truncate text-sm font-medium" title={file.sourceUrl ?? file.relativePath ?? file.name}>
                                            {file.name}
                                        </span>
                                        {isStopped(file) ? (
                                            <Badge className="bg-muted text-muted-foreground px-1.5 py-0" variant="secondary">
                                                {t`Stopped`}
                                            </Badge>
                                        ) : (
                                            <Badge className={`px-1.5 py-0 ${STATUS_COLORS[file.status] ?? STATUS_COLORS.pending}`} variant="secondary">
                                                {file.status}
                                            </Badge>
                                        )}
                                    </div>
                                    <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-2 text-xs">
                                        {file.sourceUrl ? <span className="truncate">{file.sourceUrl}</span> : <span>{formatFileSize(file.size)}</span>}
                                        {file.relativePath && file.relativePath !== file.name && <span className="truncate">{file.relativePath}</span>}
                                        {file.chunkCount != null && <span>{t`${file.chunkCount} chunks`}</span>}
                                        {file.summary && (
                                            <span className="truncate" title={file.summary}>
                                                {file.summary}
                                            </span>
                                        )}
                                    </div>
                                    {file.status === "processing" && file.ingestProgress && <KnowledgeFileProgress progress={file.ingestProgress} />}
                                    {/* A stopped file's error only says that it was stopped, which the badge already does. */}
                                    {file.error && !isStopped(file) && <p className="text-destructive mt-0.5 text-xs">{file.error}</p>}
                                    {file.documentJob && (
                                        <>
                                            <KnowledgeFileAnnouncement file={file} />
                                            {!readOnly && <KnowledgeFileJobActions file={file} onChanged={refetchFiles} />}
                                        </>
                                    )}
                                </div>
                                {!readOnly && (
                                    <>
                                        <MoveToCollection
                                            collections={ownCollections}
                                            current={file.collectionId}
                                            fileName={file.name}
                                            onMove={(collectionId) => handleMove(file._id, collectionId)}
                                        />
                                        <Button
                                            aria-label={t`Remove file`}
                                            className="h-6 w-6 shrink-0"
                                            disabled={isBusy}
                                            onClick={() => removeFile({ fileId: file._id })}
                                            size="icon"
                                            variant="ghost"
                                        >
                                            {isBusy ? (
                                                <CircleNotchIcon aria-hidden="true" className="h-3 w-3 animate-spin" />
                                            ) : (
                                                <TrashIcon aria-hidden="true" className="h-3 w-3" />
                                            )}
                                        </Button>
                                    </>
                                )}
                            </li>
                        ))}
                    </ul>
                ) : (
                    !isUploading && (
                        <div className="text-muted-foreground py-2 text-sm">
                            {scope === "all" ? t`No files in your knowledge base yet. Upload documents above to get started.` : t`No files here yet.`}
                        </div>
                    )
                )}
            </div>

            {/* Clear all */}
            {!readOnly && visibleFiles && visibleFiles.length > 0 && (
                <div className="border-border/50 flex justify-end border-t py-3">
                    <AlertDialog>
                        {/* Base UI composes via `render`, not Radix's `asChild`. */}
                        <AlertDialogTrigger render={<Button disabled={isBusy} size="sm" variant="destructive" />}>
                            {isRemovingAll ? (
                                <CircleNotchIcon aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />
                            ) : (
                                <TrashIcon aria-hidden="true" className="mr-2 h-4 w-4" />
                            )}
                            {scope === "all" ? t`Remove all files` : t`Remove these files`}
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                            <AlertDialogHeader>
                                <AlertDialogTitle>{t`Remove ${visibleFiles.length} knowledge base files?`}</AlertDialogTitle>
                                <AlertDialogDescription>
                                    {t`This will permanently remove these ${visibleFiles.length} files from your knowledge base, including their indexed content. Files you added from your vault stay there; other files are deleted.`}
                                </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel>{t`Cancel`}</AlertDialogCancel>
                                <AlertDialogAction onClick={handleRemoveAll} variant="destructive">{t`Remove all`}</AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                </div>
            )}

            {dialog && (
                <Suspense fallback={null}>
                    <CollectionDialog
                        initial={
                            dialog === "edit" && selected
                                ? { description: selected.description ?? "", name: selected.name, shareWithOrganization: selected.shared }
                                : undefined
                        }
                        isSaving={isSavingCollection}
                        onOpenChange={(open) => {
                            if (!open) {
                                setDialog(null);
                            }
                        }}
                        onSave={async (draft) => {
                            try {
                                if (dialog === "edit" && ownSelected) {
                                    await updateCollection({ collectionId: ownSelected, ...draft });
                                } else {
                                    setScope(await createCollection(draft));
                                }

                                setDialog(null);
                                void refetchCollections();
                            } catch (error) {
                                toast.error(error instanceof Error && error.message ? error.message : t`Failed to save collection`);
                            }
                        }}
                        open
                        organizationName={organizationName}
                    />
                </Suspense>
            )}
        </SettingsCard>
    );
};

export default KnowledgeBaseSettings;
