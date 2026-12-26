import { useLingui } from "@lingui/react/macro";

import createEmailSchema from "@/features/auth/validators/email-schema";

/** The email address rule of the auth forms, with its message in the reader's language. */
export default function useEmailSchema() {
    const { t } = useLingui();

    return createEmailSchema(t`Invalid email format or aliasing not allowed`);
}
