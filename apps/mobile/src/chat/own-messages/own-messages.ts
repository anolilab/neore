import { toPromptPreview } from "@neore/chat-ui/utils/prompt-preview";

import type { ShownRow } from "../chunk-batcher";

/** About two lines of a phone, and as much as a screen reader should say of a message it goes to. */
const PREVIEW_CHARS = 120;

/** A message of the person's own (`own-text.ts`). */
export type OwnRow = ShownRow & { ownText: string };

export const ownRowsOf = (rows: ReadonlyArray<ShownRow>): OwnRow[] => rows.filter((row): row is OwnRow => row.ownText !== undefined);

export const previewOf = ({ ownText }: OwnRow): string => toPromptPreview(ownText, PREVIEW_CHARS);
