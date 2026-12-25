import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui/components/select";

/** A step's small select, named by `label` for screen readers. */
const CompactSelect = <T extends string>({
    id,
    items,
    label,
    onSelect,
    value,
}: {
    id?: string;
    items: ReadonlyArray<{ label: string; value: T }>;
    label: string;
    onSelect: (value: T) => void;
    value: T;
}) => (
    <Select
        items={items}
        onValueChange={(next) => {
            if (next !== null) {
                onSelect(next as T);
            }
        }}
        value={value}
    >
        <SelectTrigger aria-label={label} className="nodrag h-8 text-sm" id={id}>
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

export default CompactSelect;
