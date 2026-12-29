"use client";

import type { FC } from "react";

import { useAgentResets } from "../hooks/use-agent-resets";
import AgentResets from "./agent-resets";

/**
 * The tries to use a reset whose end is not known, of the agents that are not `shown` with their limits: a report of limits
 * expires, and the way to find out must not go with it.
 */
const OpenResets: FC<{ shown: string[] }> = ({ shown }) => {
    const { resets } = useAgentResets();
    const open = resets.filter(({ id, isOpen }) => isOpen && !shown.includes(id));

    return open.map(({ id, label }) => (
        <section aria-label={label} key={id}>
            <h2 className="mb-2 text-sm font-medium">{label}</h2>
            <AgentResets id={id} />
        </section>
    ));
};

export default OpenResets;
