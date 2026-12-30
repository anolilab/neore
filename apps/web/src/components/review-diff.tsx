import { useLingui } from "@lingui/react/macro";

export interface ReviewDiffLine {
    kind: "added" | "removed" | "same";
    text: string;
}

export interface ReviewDiffPart {
    key: string;
    label: string;
    lines: ReviewDiffLine[];
}

const LINE_STYLES = {
    added: "bg-success/10 px-3 whitespace-pre-wrap break-words",
    removed: "bg-destructive/10 px-3 whitespace-pre-wrap break-words line-through decoration-destructive/40",
    same: "text-muted-foreground px-3 whitespace-pre-wrap break-words",
} as const;

const LINE_MARKERS = { added: "+ ", removed: "− ", same: "  " } as const;

/** The parts a suggested change touches, line by line. Colour is never the only signal: each line has a marker and reader text. */
const ReviewDiff = ({ label, parts }: { label: string; parts: ReadonlyArray<ReviewDiffPart> }) => {
    const { t } = useLingui();
    const lineLabels = { added: t`Added:`, removed: t`Removed:` };

    return (
        <ul aria-label={label} className="space-y-3">
            {parts.map((part) => (
                <li className="border-border/50 rounded-lg border text-xs" key={part.key}>
                    <p className="border-border/50 border-b px-3 py-1.5 font-medium">{part.label}</p>
                    <div className="max-h-60 overflow-auto font-mono">
                        {part.lines.map((line, index) => (
                            // Lines are positional; the diff is rebuilt, never reordered.
                            <div className={LINE_STYLES[line.kind]} key={index}>
                                <span aria-hidden="true">{LINE_MARKERS[line.kind]}</span>
                                {line.kind !== "same" && <span className="sr-only">{lineLabels[line.kind]} </span>}
                                {line.text}
                            </div>
                        ))}
                    </div>
                </li>
            ))}
        </ul>
    );
};

export default ReviewDiff;
