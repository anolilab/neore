import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";

/** The value a select holds for "no filter": a select cannot hold an empty one. */
export const ANY = "any";

/** One filter of a list: a select whose {@link ANY} entry means "not filtered by this". */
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

export default FilterSelect;
