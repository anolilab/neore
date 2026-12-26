import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "What an organization's owner asks of its members' sign-ins, judged on every request of a member by the Worker (`access-reader.ts`) and by better-auth's own routes.",
    tables: ["organizationAuditEvents", "organizationDomains", "organizationSecurity", "ssoProvider"],
});
