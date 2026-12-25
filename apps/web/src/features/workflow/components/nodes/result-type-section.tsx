import { Trans } from "@lingui/react/macro";
import { Switch } from "@ui/components/switch";
import type { ReactNode } from "react";

import SchemaEditor from "./schema-editor";

/** The optional type of a step's result: off, or the fields it must have. */
const ResultTypeSection = ({ hint, onChange, schema }: { hint: ReactNode; onChange: (schema: unknown) => void; schema: unknown }) => (
    <div className="space-y-1.5">
        {/* eslint-disable-next-line jsx-a11y/label-has-associated-control -- the switch is inside */}
        <label className="nodrag flex items-center justify-between gap-2 text-xs">
            <Trans>Result has fixed fields</Trans>
            <Switch
                checked={schema !== undefined}
                onCheckedChange={(on) => {
                    onChange(on ? { properties: {}, type: "object" } : undefined);
                }}
            />
        </label>
        {schema !== undefined && (
            <>
                <p className="text-muted-foreground text-xs">{hint}</p>
                <SchemaEditor onChange={onChange} schema={schema} />
            </>
        )}
    </div>
);

export default ResultTypeSection;
