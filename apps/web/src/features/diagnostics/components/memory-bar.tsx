import type { FC } from "react";

import type { Segment } from "../lib/segments";

/** The computer's memory as one bar, with the same colours as the rows under it, which say it in words. */
export const MemoryBar: FC<{ label: string; segments: ReadonlyArray<Segment> }> = ({ label, segments }) => (
    <div aria-label={label} className="flex h-3 gap-0.5" role="img">
        {segments.map(({ color, key, memoryKb }) => (
            <i className="min-w-0.5 basis-0 rounded-[2px]" key={key} style={{ background: color, flexGrow: memoryKb }} />
        ))}
    </div>
);

export const Swatch: FC<{ color: string }> = ({ color }) => <i aria-hidden="true" className="size-2 shrink-0 rounded-[2px]" style={{ background: color }} />;
