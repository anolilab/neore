import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

import { localizedPage } from "@/lib/localized-page";
import { seo } from "@/lib/seo";

const PAGES = {
    "/kuendigen": {
        description: msg`Cancel a paid Neore plan online, without signing in.`,
        title: msg`Cancel a contract`,
    },
    "/widerrufen": {
        description: msg`Withdraw from the purchase of a paid Neore plan online, without signing in.`,
        title: msg`Withdraw from a contract`,
    },
} as const;

const contractEndHead = (path: keyof typeof PAGES, i18n: I18n) => {
    const { description, title } = PAGES[path];
    const { links, url } = localizedPage(path, i18n.locale);

    return { links, meta: seo({ description: i18n._(description), title: i18n._(title), url }) };
};

export default contractEndHead;
