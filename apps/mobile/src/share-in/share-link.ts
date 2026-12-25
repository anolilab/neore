/** The address expo-sharing opens the app with after a share (`neore-mobile://expo-sharing`). It carries no content. */
const SHARE_LINK = /^(?:[a-z][\d+.a-z-]*:\/\/|\/)?expo-sharing\/?(?:[?#].*)?$/iu;

export const isShareLink = (link: string): boolean => SHARE_LINK.test(link);
