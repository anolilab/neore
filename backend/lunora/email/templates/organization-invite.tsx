import { BaseEmail, EmailAction } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

type OrganizationInviteEmailProps = {
    acceptUrl: string;
    inviterEmail: string;
    inviterName: string;
    organizationName: string;
    role?: string;
    to: string;
};

const OrganizationInviteEmail = ({ acceptUrl, inviterEmail, inviterName, organizationName, role = "member", to }: OrganizationInviteEmailProps) => (
    <BaseEmail previewText={`${inviterName} has invited you to join ${organizationName}`} title={`Join ${organizationName}`}>
        <Text style={styles.text}>
            {inviterName} ({inviterEmail}) has invited you to join the organization <strong>{organizationName}</strong>
            {role === "member" ? "" : ` as ${role}`}. The invitation expires in 7 days.
        </Text>
        <EmailAction href={acceptUrl}>Accept invitation</EmailAction>
        <Text style={styles.quiet}>This invitation is for {to}. If you were not expecting it, you can ignore this email.</Text>
    </BaseEmail>
);

export default OrganizationInviteEmail;
