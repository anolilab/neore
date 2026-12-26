/** Who wrote a message whose account is gone, in the phone's own languages (as `stop-text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const TEXT = {
    de: "Gelöschter Benutzer",
    en: "Deleted user",
    es: "Usuario eliminado",
    fr: "Utilisateur supprimé",
    it: "Utente eliminato",
    ja: "削除されたユーザー",
    pl: "Usunięty użytkownik",
    pt: "Usuário excluído",
    zh: "已删除的用户",
};

export const deletedUserText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): string => pickByLocale(TEXT, locale);
