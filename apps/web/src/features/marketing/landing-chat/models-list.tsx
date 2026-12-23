import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { MODEL_KINDS } from "./site-links";

const MODEL_LINK = "focus-visible:ring-ring block rounded-md px-3 py-2.5 text-lg outline-none hover:underline focus-visible:ring-2";

/** Some models of each kind from the built-in catalogue, while the picker has none: on the server, until they load, and when they cannot. */
const ModelsList: FC = () => {
    const { i18n, t } = useLingui();

    return (
        <div className="flex h-[30rem] flex-col justify-between gap-6 overflow-y-auto p-5 sm:p-6">
            <div className="grid gap-x-6 gap-y-8 sm:grid-cols-3">
                {MODEL_KINDS.map(({ hash, label, models }) => (
                    <div key={hash}>
                        <h3 className="px-3 pb-1 text-xl font-semibold tracking-[-0.02em]">{i18n._(label)}</h3>
                        <ul>
                            {models.map(({ name, slug }) => (
                                <li key={slug}>
                                    <Link className={MODEL_LINK} params={{ modelSlug: slug }} to="/models/$modelSlug" translate="no">
                                        {name}
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    </div>
                ))}
            </div>
            <Link className="focus-visible:ring-ring w-fit rounded-md px-3 py-2.5 underline underline-offset-4 outline-none focus-visible:ring-2" to="/models">
                {t`See every model`}
            </Link>
        </div>
    );
};

export default ModelsList;
