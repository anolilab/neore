const SLUG_AT_START = /^\s*\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s|$)/;

/** The slug of the skill a draft invokes, when it starts with `/slug`. */
export const skillSlugOf = (draft: string): string | undefined => SLUG_AT_START.exec(draft)?.[1];
