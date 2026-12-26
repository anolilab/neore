import CopyButton from "@/components/copy-button";

/** One value to enter somewhere else, exactly as it is, with its name. */
const CopyField = ({ label, value }: { label: string; value: string }) => (
    <div className="flex min-w-0 flex-col gap-1">
        <dt className="text-muted-foreground text-xs">{label}</dt>
        <dd className="flex min-w-0 items-center gap-1">
            <code className="bg-muted min-w-0 rounded px-2 py-1 text-xs break-all">{value}</code>
            <CopyButton textToCopy={value} />
        </dd>
    </div>
);

export default CopyField;
