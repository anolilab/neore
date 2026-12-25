import { useLingui } from "@lingui/react/macro";
import type { BranchPredicate, PredicateOp } from "@neore/backend/workflow/predicates";
import { INPUT_REFERENCE, PREDICATE_OPS } from "@neore/backend/workflow/predicates";
import { Input } from "@ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui/components/select";

import type { UpstreamStep } from "../../utils/upstream-steps";

type ValueKind = "boolean" | "number" | "text";

const kindOf = (value: BranchPredicate["right"]): ValueKind => {
    if (typeof value === "boolean" || typeof value === "number") {
        return typeof value as ValueKind;
    }

    return "text";
};

/** `value` read as `kind`, so changing the kind keeps what it can of the value. */
const valueAs = (kind: ValueKind, value: BranchPredicate["right"]): boolean | number | string => {
    if (kind === "boolean") {
        return value !== false && value !== "false";
    }

    if (kind === "number") {
        const number = Number(value);

        return Number.isFinite(number) ? number : 0;
    }

    return String(value ?? "");
};

/** One rule of a branch step: which result, how it is compared, and with what. */
const PredicateFields = ({
    onChange,
    predicate,
    steps,
}: {
    onChange: (predicate: BranchPredicate) => void;
    predicate: BranchPredicate;
    steps: ReadonlyArray<UpstreamStep>;
}) => {
    const { t } = useLingui();
    const [source = INPUT_REFERENCE, ...path] = predicate.left.split(".");
    const kind = kindOf(predicate.right);

    const sources = [
        { label: t`This step's input`, value: INPUT_REFERENCE },
        ...steps.map((step) => {
            return { label: step.label, value: step.id };
        }),
    ];
    const operatorLabels: Record<PredicateOp, string> = {
        contains: t`contains`,
        eq: t`is`,
        exists: t`has a value`,
        gt: t`is greater than`,
        lt: t`is less than`,
        ne: t`is not`,
    };
    const operators = PREDICATE_OPS.map((op) => {
        return { label: operatorLabels[op], value: op };
    });
    const kinds: { label: string; value: ValueKind }[] = [
        { label: t`Text`, value: "text" },
        { label: t`Number`, value: "number" },
        { label: t`Yes or no`, value: "boolean" },
    ];
    const answers = [
        { label: t`Yes`, value: "true" },
        { label: t`No`, value: "false" },
    ];

    const select = <T extends string>(label: string, items: { label: string; value: T }[], value: T, onSelect: (next: T) => void) => (
        <Select
            items={items}
            onValueChange={(next) => {
                if (next !== null) {
                    onSelect(next as T);
                }
            }}
            value={value}
        >
            <SelectTrigger aria-label={label} className="nodrag h-8 text-sm">
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                        {item.label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );

    const setLeft = (root: string, rest: string) => {
        const cleaned = rest.replaceAll(/\s/g, "");

        onChange({ ...predicate, left: cleaned === "" ? root : `${root}.${cleaned}` });
    };

    return (
        <div className="space-y-1.5">
            {select(t`Compare the result of`, sources, source, (next) => {
                setLeft(next, "");
            })}
            <Input
                aria-label={t`Field in the result (optional)`}
                className="nodrag h-8 text-sm"
                onChange={(event) => {
                    setLeft(source, event.target.value);
                }}
                placeholder={t`Field, for example items.0.title`}
                value={path.join(".")}
            />
            {select(t`Comparison`, operators, predicate.op, (op) => {
                onChange(op === "exists" ? { left: predicate.left, op } : { ...predicate, op, right: predicate.right ?? "" });
            })}
            {predicate.op !== "exists" && (
                <div className="grid grid-cols-2 gap-1.5">
                    {select(t`Kind of value`, kinds, kind, (next) => {
                        onChange({ ...predicate, right: valueAs(next, predicate.right) });
                    })}
                    {kind === "boolean" ? (
                        select(t`Value`, answers, String(predicate.right), (next) => {
                            onChange({ ...predicate, right: next === "true" });
                        })
                    ) : (
                        <Input
                            aria-label={t`Value`}
                            className="nodrag h-8 text-sm"
                            onChange={(event) => {
                                onChange({ ...predicate, right: valueAs(kind, event.target.value) });
                            }}
                            type={kind === "number" ? "number" : "text"}
                            value={String(predicate.right ?? "")}
                        />
                    )}
                </div>
            )}
        </div>
    );
};

export default PredicateFields;
