/**
 * The mutation scope of every write to a canvas document's content (editor saves and version restores): TanStack runs the mutations of
 * one scope one after another, so an older write still in flight cannot finish after, and overwrite, a newer one.
 */
export const DOCUMENT_SAVE_SCOPE = { id: "canvas-document-save" };
