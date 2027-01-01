import CopyButton from "@/components/copy-button";
import { Private } from "@/features/hiding/components/private";

/** One value to enter somewhere else, exactly as it is, with its name. `isPrivate` for a credential: it is covered while the screen is shared. */
const CopyField = ({ isPrivate = false, label, value }: { isPrivate?: boolean; label: string; value: string }) => (
    <div className="flex min-w-0 flex-col gap-1">
        <dt className="text-muted-foreground text-xs">{label}</dt>
        <dd className="flex min-w-0 items-center gap-1">
            <code className="bg-muted min-w-0 rounded px-2 py-1 text-xs break-all">{isPrivate ? <Private label={label}>{value}</Private> : value}</code>
            <CopyButton textToCopy={value} />
        </dd>
    </div>
);

export default CopyField;
