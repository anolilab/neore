/**
 * Whether `url` carries a login (a username or password before the host). A header value is kept encrypted where an address is
 * stored and logged as plain text, so an address that holds a secret is refused. `false` for a value that is not an address:
 * each caller has its own answer for that.
 */
export const urlCarriesLogin = (url: string): boolean => {
    try {
        const { password, username } = new URL(url);

        return username !== "" || password !== "";
    } catch {
        return false;
    }
};
