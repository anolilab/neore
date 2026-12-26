import { defineModule } from "lunorash/server";

export default defineModule({
    description:
        "User provisioning (SCIM 2.0): an organization's directory says who may join and whose access is closed. Its routes answer to the organization's own token.",
    tables: ["scimTokens", "scimUsers"],
});
