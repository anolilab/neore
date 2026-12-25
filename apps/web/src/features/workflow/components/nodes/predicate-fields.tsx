import { useLingui } from "@lingui/react/macro";
import type { BranchPredicate, PredicateOp } from "@neore/backend/workflow/predicates";
import { INPUT_REFERENCE, PREDICATE_OPS } from "@neore/backend/workflow/predicates";
import { Input } from "@ui/components/input";

import type { UpstreamStep } from "../../utils/upstream-steps";
import CompactSelect from "./compact-select";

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

    const setLeft = (root: string, rest: string) => {
        const cleaned = rest.replaceAll(/\s/g, "");

        onChange({ ...predicate, left: cleaned === "" ? root : `${root}.${cleaned}` });
    };

    return (
        <div className="space-y-1.5">
            <CompactSelect
                items={sources}
                label={t`Compare the result of`}
                onSelect={(next) => {
                    setLeft(next, "");
                }}
                value={source}
            />
            <Input
                aria-label={t`Field in the result (optional)`}
                className="nodrag h-8 text-sm"
                onChange={(event) => {
                    setLeft(source, event.target.value);
                }}
                placeholder={t`Field, for example items.0.title`}
                value={path.join(".")}
            />
            <CompactSelect
                items={operators}
                label={t`Comparison`}
                onSelect={(op) => {
                    onChange(op === "exists" ? { left: predicate.left, op } : { ...predicate, op, right: predicate.right ?? "" });
                }}
                value={predicate.op}
            />
            {predicate.op !== "exists" && (
                <div className="grid grid-cols-2 gap-1.5">
                    <CompactSelect
                        items={kinds}
                        label={t`Kind of value`}
                        onSelect={(next) => {
                            onChange({ ...predicate, right: valueAs(next, predicate.right) });
                        }}
                        value={kind}
                    />
                    {kind === "boolean" ? (
                        <CompactSelect
                            items={answers}
                            label={t`Value`}
                            onSelect={(next) => {
                                onChange({ ...predicate, right: next === "true" });
                            }}
                            value={String(predicate.right)}
                        />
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
