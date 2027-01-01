import { DEFAULT_THREAD_TITLE } from "@neore/ai/constants";

/**
 * A chat's title as the person reads it. One that nobody has named is stored under an English default, which the automatic titles look for: the
 * stored title stays, and the screen shows `newChat`, the app's own words for a new chat.
 */
const shownChatTitle = (title: string | undefined, newChat: string): string | undefined => (title === DEFAULT_THREAD_TITLE ? newChat : title);

export default shownChatTitle;
