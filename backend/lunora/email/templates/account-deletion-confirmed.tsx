import type { ReactElement } from "react";

import { BaseEmail } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const AccountDeletionConfirmedEmail = (): ReactElement => (
    <BaseEmail previewText="Your account has been deleted" title="Your account has been deleted">
        <Text style={styles.text}>
            Your account and all associated personal data have been permanently deleted from our systems in accordance with your request and GDPR Article 17
            (Right to Erasure).
        </Text>
        <Text style={styles.text}>The following data has been removed:</Text>
        <ul style={styles.list}>
            <li>Your profile and account information</li>
            <li>All conversations and messages</li>
            <li>Uploaded files and folders</li>
            <li>Saved prompts and preferences</li>
            <li>Usage history and analytics data</li>
        </ul>
        <Text style={styles.text}>This cannot be undone. To use Neore again, create a new account.</Text>
        <Text style={styles.quiet}>If you have any questions, please contact our Data Protection Officer at {process.env.DPO_EMAIL || "dpo@example.com"}.</Text>
    </BaseEmail>
);

export default AccountDeletionConfirmedEmail;
