import { useLingui } from "@lingui/react/macro";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";

import type { SharingHistoryFilters } from "../hooks/use-sharing-history";
import type { SharingHistoryItemKind } from "../lib/describe-event";
import { eventLabel, FILTERABLE_KINDS } from "../lib/describe-event";

/** The value a select holds for "no filter": a select cannot hold an empty one. */
const ANY = "any";

const FilterSelect = ({
    items,
    label,
    onChange,
    value,
}: {
    items: Record<string, string>;
    label: string;
    onChange: (value: string | undefined) => void;
    value: string | undefined;
}) => (
    <Select items={items} onValueChange={(next: string | null) => onChange(next === null || next === ANY ? undefined : next)} value={value ?? ANY}>
        <SelectTrigger aria-label={label} className="w-auto min-w-36">
            <SelectValue />
        </SelectTrigger>
        <SelectContent>
            {Object.entries(items).map(([key, text]) => (
                <SelectItem key={key} value={key}>
                    {text}
                </SelectItem>
            ))}
        </SelectContent>
    </Select>
);

const HistoryFilters = ({
    filters,
    onChange,
    people,
}: {
    filters: SharingHistoryFilters;
    onChange: (filters: SharingHistoryFilters) => void;
    people: ReadonlyArray<{ id: string; name: string }>;
}) => {
    const { i18n, t } = useLingui();
    const kinds: Record<string, string> = {
        [ANY]: t`All events`,
        ...Object.fromEntries(FILTERABLE_KINDS.map((kind) => [kind, i18n._(eventLabel(kind))])),
    };
    const itemKinds: Record<string, string> = { [ANY]: t`All items`, ruleFile: t`Rule files`, skill: t`Skills`, thread: t`Chats` };
    const persons: Record<string, string> = { [ANY]: t`Everyone`, ...Object.fromEntries(people.map((person) => [person.id, person.name])) };

    return (
        <div className="flex flex-wrap gap-2">
            <FilterSelect items={kinds} label={t`Kind of event`} onChange={(kind) => onChange({ ...filters, kind })} value={filters.kind} />
            <FilterSelect
                items={itemKinds}
                label={t`Type of item`}
                onChange={(itemKind) => onChange({ ...filters, itemKind: itemKind as SharingHistoryItemKind | undefined })}
                value={filters.itemKind}
            />
            <FilterSelect items={persons} label={t`Person`} onChange={(personId) => onChange({ ...filters, personId })} value={filters.personId} />
        </div>
    );
};

export default HistoryFilters;
