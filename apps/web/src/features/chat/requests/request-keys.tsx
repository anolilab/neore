"use client";

import type { FC, ReactNode } from "react";
import { useRef } from "react";

import { RequestKeysContext } from "./request-control";
import { useRequestKeys } from "./use-request-keys";

/** Gives the request cards inside it their keys (`use-request-keys.ts`). It lays nothing out itself. */
const RequestKeys: FC<{ children: ReactNode }> = ({ children }) => {
    const ref = useRef<HTMLDivElement>(null);

    useRequestKeys(ref);

    return (
        <div className="contents" ref={ref}>
            <RequestKeysContext value>{children}</RequestKeysContext>
        </div>
    );
};

export default RequestKeys;
