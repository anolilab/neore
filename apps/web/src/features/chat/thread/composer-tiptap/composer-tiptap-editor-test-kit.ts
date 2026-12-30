/**
 * What the tests of the composer's editor stand on: the modules around it that need a session, a query client or a compiled
 * catalog, each with the plainest answer. A test file mocks each module itself with the one kept here, since `vi.mock` acts only on
 * the file it is in, and writes its own where it needs another answer.
 */

export const lingui = {
    useLingui: () => {
        return {
            i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
            t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
        };
    },
};

export const linguiCore = {
    msg: (strings: TemplateStringsArray) => {
        return { id: strings.join("") };
    },
    plural: (value: number, forms: { one: string; other: string }) => forms.other.split("#").join(String(value)),
};

export const noUserSettings = {
    useUserSettings: () => {
        return { data: null };
    },
};

export const noFavoriteModels = {
    default: () => {
        return { favoriteModelIds: [] };
    },
};

export const noFlaggedModels = { default: () => [] };

export const noMentionPrefetch = { default: () => false };

export const noChatMessages = {
    useChatMessages: () => {
        return { messages: [] };
    },
};

/** A popup that shows nothing: the popups need a query client and auth. */
export const noPopup = { default: () => null };
