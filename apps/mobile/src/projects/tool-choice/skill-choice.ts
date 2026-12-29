/**
 * Which of their skills the chats of a project use, on the phone: the screen and the rules of the choice of servers
 * (`tool-choice-view.tsx`), over the person's skills. A skill is named by its id. Only the words that name skills are here.
 */
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import { withFinally } from "@/lib/guarded";
import { pickByLocale } from "@/notifications/approval-category";
import { SKILLS_READ_TIMEOUT_MS } from "@/skills/skills-api";

import type { ChoiceSource } from "./api";
import type { ToolChoiceText } from "./text";
import { toolChoiceText } from "./text";

type SkillWords = Pick<ToolChoiceText, "all" | "description" | "entry" | "laterNote" | "nothingToChoose" | "title"> & { off: string };

const en: SkillWords = {
    all: "Every skill I have switched on, including ones I add later",
    description:
        "Choose which of your skills the chats in this project can use. This is your own choice, and no one else sees it. It can only narrow what a chat uses.",
    entry: "Skills for this project",
    laterNote: "A skill you add later is left out until you switch it on here.",
    nothingToChoose: "You have no skills yet. Chats in this project use none.",
    off: "Switched off. Only a bot that has this skill can use it.",
    title: "Skills",
};

const TEXT: Readonly<Record<string, SkillWords>> & { en: SkillWords } = {
    de: {
        all: "Jeder Skill, den ich eingeschaltet habe, auch später hinzugefügte",
        description:
            "Lege fest, welche deiner Skills die Chats in diesem Projekt nutzen dürfen. Das ist deine eigene Auswahl, niemand sonst sieht sie. Sie kann nur einschränken, was ein Chat nutzt.",
        entry: "Skills für dieses Projekt",
        laterNote: "Ein Skill, den du später hinzufügst, bleibt ausgeschlossen, bis du ihn hier einschaltest.",
        nothingToChoose: "Du hast noch keine Skills. Chats in diesem Projekt nutzen keine.",
        off: "Ausgeschaltet. Nur ein Bot, der diesen Skill hat, kann ihn nutzen.",
        title: "Skills",
    },
    en,
    es: {
        all: "Todas las habilidades que tengo activadas, incluidas las que añada más adelante",
        description:
            "Elige cuáles de tus habilidades pueden usar los chats de este proyecto. Es tu propia elección y nadie más la ve. Solo puede restringir lo que usa un chat.",
        entry: "Habilidades de este proyecto",
        laterNote: "Una habilidad que añadas más adelante queda excluida hasta que la actives aquí.",
        nothingToChoose: "Aún no tienes habilidades. Los chats de este proyecto no usan ninguna.",
        off: "Desactivada. Solo puede usarla un bot que tenga esta habilidad.",
        title: "Habilidades",
    },
    fr: {
        all: "Toutes les compétences que j'ai activées, y compris celles que j'ajouterai plus tard",
        description:
            "Choisissez lesquelles de vos compétences les chats de ce projet peuvent utiliser. C'est votre propre choix, personne d'autre ne le voit. Il ne peut que restreindre ce qu'un chat utilise.",
        entry: "Compétences de ce projet",
        laterNote: "Une compétence ajoutée plus tard est exclue tant que vous ne l'activez pas ici.",
        nothingToChoose: "Vous n'avez pas encore de compétences. Les chats de ce projet n'en utilisent aucune.",
        off: "Désactivée. Seul un bot qui a cette compétence peut l'utiliser.",
        title: "Compétences",
    },
    it: {
        all: "Tutte le skill che ho attivato, anche quelle che aggiungerò in seguito",
        description:
            "Scegli quali delle tue skill possono usare le chat di questo progetto. È una scelta tua e nessun altro la vede. Può solo restringere ciò che una chat usa.",
        entry: "Skill di questo progetto",
        laterNote: "Una skill che aggiungi in seguito resta esclusa finché non la attivi qui.",
        nothingToChoose: "Non hai ancora skill. Le chat di questo progetto non ne usano.",
        off: "Disattivata. Solo un bot che ha questa skill può usarla.",
        title: "Skill",
    },
    ja: {
        all: "オンにしているすべてのスキル（あとで追加するものも含む）",
        description:
            "このプロジェクトのチャットが使えるスキルを選びます。これはあなた自身の選択で、ほかの人には見えません。チャットが使うものを絞り込むだけです。",
        entry: "このプロジェクトのスキル",
        laterNote: "あとで追加したスキルは、ここでオンにするまで対象外です。",
        nothingToChoose: "スキルはまだありません。このプロジェクトのチャットは何も使いません。",
        off: "オフになっています。このスキルを持つボットだけが使えます。",
        title: "スキル",
    },
    pl: {
        all: "Wszystkie włączone przeze mnie umiejętności, także dodane później",
        description:
            "Wybierz, z których Twoich umiejętności mogą korzystać czaty w tym projekcie. To Twój własny wybór i nikt inny go nie widzi. Może tylko zawęzić to, czego używa czat.",
        entry: "Umiejętności tego projektu",
        laterNote: "Umiejętność dodana później jest pomijana, dopóki jej tu nie włączysz.",
        nothingToChoose: "Nie masz jeszcze umiejętności. Czaty w tym projekcie nie używają żadnych.",
        off: "Wyłączona. Może jej używać tylko bot, który ma tę umiejętność.",
        title: "Umiejętności",
    },
    pt: {
        all: "Todas as habilidades que ativei, inclusive as que eu adicionar depois",
        description:
            "Escolha quais das suas habilidades os chats deste projeto podem usar. É uma escolha sua e ninguém mais a vê. Ela só pode restringir o que um chat usa.",
        entry: "Habilidades deste projeto",
        laterNote: "Uma habilidade que você adicionar depois fica de fora até você ativá-la aqui.",
        nothingToChoose: "Você ainda não tem habilidades. Os chats deste projeto não usam nenhuma.",
        off: "Desativada. Só um bot que tenha esta habilidade pode usá-la.",
        title: "Habilidades",
    },
    zh: {
        all: "我已开启的所有技能，包括之后添加的",
        description: "选择此项目中的聊天可以使用你的哪些技能。这是你自己的选择，其他人看不到。它只能缩小聊天使用的范围。",
        entry: "此项目的技能",
        laterNote: "之后添加的技能在你于此处开启之前不会被使用。",
        nothingToChoose: "你还没有技能。此项目中的聊天不会使用任何一个。",
        off: "已关闭。只有拥有此技能的机器人才能使用它。",
        title: "技能",
    },
};

/** The words in the phone's language, the shared ones from the choice of servers. */
export const skillChoiceText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ToolChoiceText => {
    return { ...toolChoiceText(locale), ...pickByLocale(TEXT, locale) };
};

export const SKILL_CHOICE: ChoiceSource = {
    /** The choice and the skills the person has added, the switched-on ones first. One failing read fails the whole read. */
    read: async (client, projectId, userId) => {
        // An action has no deadline of its own.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SKILLS_READ_TIMEOUT_MS);

        return await withFinally(
            async () => {
                const [saved, skills] = await Promise.all([
                    client.query(api.projects.skill_choice.getProjectSkillChoice, { projectId: projectId as Id<"projects"> }),
                    client.action(api.skills.functions.getSkills, { fresh: true, sortBy: "alphabetical" }, { signal: controller.signal }),
                ]);
                const options = skills
                    // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                    .filter((skill) => skill.enabled || skill.isInstalled || skill.userId === userId || saved?.includes(skill._id))
                    .map((skill) => {
                        // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                        return { isOff: !skill.enabled, isShared: false, key: skill._id, name: `${skill.name} /${skill.slug}` };
                    });

                return { options: [...options.filter((option) => !option.isOff), ...options.filter((option) => option.isOff)], saved: saved ?? undefined };
            },
            () => clearTimeout(timer),
        );
    },
    save: async (client, projectId, skillIds) => {
        await client.mutation(
            api.projects.skill_choice.setProjectSkillChoice,
            // eslint-disable-next-line unicorn/no-null -- the procedure's own value for "no choice"
            { projectId: projectId as Id<"projects">, skillIds: skillIds ?? null },
            { onlineOnly: true },
        );
    },
    text: skillChoiceText,
};
