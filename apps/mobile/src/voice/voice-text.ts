/** The words of a running recording, in the phone's own languages (as `chat/stop-text.ts`). English is the fallback. `{count}` is filled by `fill`. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    discard: "Discard",
    discarded: "Recording discarded.",
    done: "Done",
    endsAway: "It ends when you leave the app.",
    goesOn: "It goes on when you leave the app, with the microphone on.",
    hint: "Tap to record and tap again to add the words, or hold while you speak",
    label: "Voice input",
    lastSeconds: "Seconds left: {count}",
    paused: "Paused. The recording goes on when the microphone is free.",
    recording: "Recording. Press Done to add the words to your message.",
    recordingHeld: "Recording. Release to add the words to your message.",
    recordingLabel: "Stop and add the words",
    retry: "Try again",
    transcribing: "Turning your recording into text…",
};

export type VoiceText = typeof en;

const de: VoiceText = {
    discard: "Verwerfen",
    discarded: "Aufnahme verworfen.",
    done: "Fertig",
    endsAway: "Sie endet, wenn du die App verlässt.",
    goesOn: "Sie läuft weiter, wenn du die App verlässt, und das Mikrofon bleibt an.",
    hint: "Tippe, um aufzunehmen, und tippe erneut, um den Text einzufügen, oder halte gedrückt, während du sprichst",
    label: "Spracheingabe",
    lastSeconds: "Sekunden übrig: {count}",
    paused: "Pausiert. Die Aufnahme geht weiter, sobald das Mikrofon frei ist.",
    recording: "Aufnahme läuft. Tippe auf „Fertig“, um den Text in deine Nachricht einzufügen.",
    recordingHeld: "Aufnahme läuft. Lass los, um den Text in deine Nachricht einzufügen.",
    recordingLabel: "Beenden und Text einfügen",
    retry: "Noch einmal versuchen",
    transcribing: "Deine Aufnahme wird in Text umgewandelt …",
};

const es: VoiceText = {
    discard: "Descartar",
    discarded: "Grabación descartada.",
    done: "Listo",
    endsAway: "Termina cuando sales de la app.",
    goesOn: "Sigue cuando sales de la app, con el micrófono activado.",
    hint: "Toca para grabar y vuelve a tocar para añadir el texto, o mantén pulsado mientras hablas",
    label: "Entrada de voz",
    lastSeconds: "Segundos restantes: {count}",
    paused: "En pausa. La grabación seguirá cuando el micrófono esté libre.",
    recording: "Grabando. Pulsa “Listo” para añadir el texto a tu mensaje.",
    recordingHeld: "Grabando. Suelta para añadir el texto a tu mensaje.",
    recordingLabel: "Terminar y añadir el texto",
    retry: "Intentar de nuevo",
    transcribing: "Convirtiendo tu grabación en texto…",
};

const fr: VoiceText = {
    discard: "Supprimer",
    discarded: "Enregistrement supprimé.",
    done: "Terminé",
    endsAway: "Il s’arrête quand vous quittez l’app.",
    goesOn: "Il continue quand vous quittez l’app, avec le micro activé.",
    hint: "Touchez pour enregistrer et touchez de nouveau pour ajouter le texte, ou maintenez appuyé pendant que vous parlez",
    label: "Saisie vocale",
    lastSeconds: "Secondes restantes : {count}",
    paused: "En pause. L’enregistrement reprendra quand le micro sera libre.",
    recording: "Enregistrement. Appuyez sur « Terminé » pour ajouter le texte à votre message.",
    recordingHeld: "Enregistrement. Relâchez pour ajouter le texte à votre message.",
    recordingLabel: "Arrêter et ajouter le texte",
    retry: "Réessayer",
    transcribing: "Conversion de votre enregistrement en texte…",
};

const it: VoiceText = {
    discard: "Elimina",
    discarded: "Registrazione eliminata.",
    done: "Fine",
    endsAway: "Termina quando esci dall’app.",
    goesOn: "Continua quando esci dall’app, con il microfono attivo.",
    hint: "Tocca per registrare e tocca di nuovo per aggiungere il testo, oppure tieni premuto mentre parli",
    label: "Input vocale",
    lastSeconds: "Secondi rimasti: {count}",
    paused: "In pausa. La registrazione riprende quando il microfono è libero.",
    recording: "Registrazione in corso. Premi “Fine” per aggiungere il testo al messaggio.",
    recordingHeld: "Registrazione in corso. Rilascia per aggiungere il testo al messaggio.",
    recordingLabel: "Termina e aggiungi il testo",
    retry: "Riprova",
    transcribing: "Conversione della registrazione in testo…",
};

const ja: VoiceText = {
    discard: "破棄",
    discarded: "録音を破棄しました。",
    done: "完了",
    endsAway: "アプリを離れると終了します。",
    goesOn: "アプリを離れても、マイクがオンのまま続きます。",
    hint: "タップして録音し、もう一度タップすると文字を追加します。話す間、長押しすることもできます",
    label: "音声入力",
    lastSeconds: "残り秒数: {count}",
    paused: "一時停止中です。マイクが空くと録音を再開します。",
    recording: "録音中です。「完了」を押すとメッセージに文字を追加します。",
    recordingHeld: "録音中です。指を離すとメッセージに文字を追加します。",
    recordingLabel: "終了して文字を追加",
    retry: "もう一度試す",
    transcribing: "録音を文字に変換中…",
};

const pl: VoiceText = {
    discard: "Odrzuć",
    discarded: "Nagranie odrzucone.",
    done: "Gotowe",
    endsAway: "Kończy się, gdy opuścisz aplikację.",
    goesOn: "Trwa dalej po opuszczeniu aplikacji, z włączonym mikrofonem.",
    hint: "Dotknij, aby nagrać, i dotknij ponownie, aby dodać tekst, albo przytrzymaj podczas mówienia",
    label: "Wprowadzanie głosowe",
    lastSeconds: "Pozostało sekund: {count}",
    paused: "Wstrzymano. Nagrywanie ruszy dalej, gdy mikrofon będzie wolny.",
    recording: "Nagrywanie. Naciśnij „Gotowe”, aby dodać tekst do wiadomości.",
    recordingHeld: "Nagrywanie. Puść, aby dodać tekst do wiadomości.",
    recordingLabel: "Zakończ i dodaj tekst",
    retry: "Spróbuj ponownie",
    transcribing: "Zamiana nagrania na tekst…",
};

const pt: VoiceText = {
    discard: "Eliminar",
    discarded: "Gravação eliminada.",
    done: "Concluir",
    endsAway: "Termina quando sai da app.",
    goesOn: "Continua quando sai da app, com o microfone ligado.",
    hint: "Toque para gravar e toque novamente para adicionar o texto, ou mantenha premido enquanto fala",
    label: "Entrada de voz",
    lastSeconds: "Segundos restantes: {count}",
    paused: "Em pausa. A gravação continua quando o microfone estiver livre.",
    recording: "A gravar. Toque em “Concluir” para adicionar o texto à mensagem.",
    recordingHeld: "A gravar. Solte para adicionar o texto à mensagem.",
    recordingLabel: "Terminar e adicionar o texto",
    retry: "Tentar novamente",
    transcribing: "A converter a gravação em texto…",
};

const zh: VoiceText = {
    discard: "放弃",
    discarded: "已放弃录音。",
    done: "完成",
    endsAway: "离开应用时会结束。",
    goesOn: "离开应用后会继续，麦克风保持开启。",
    hint: "点按开始录音，再次点按添加文字，或在说话时按住",
    label: "语音输入",
    lastSeconds: "剩余秒数：{count}",
    paused: "已暂停。麦克风可用时将继续录音。",
    recording: "正在录音。点按“完成”将文字添加到消息中。",
    recordingHeld: "正在录音。松开即可将文字添加到消息中。",
    recordingLabel: "结束并添加文字",
    retry: "重试",
    transcribing: "正在将录音转换为文字…",
};

const TEXT: Readonly<Record<string, VoiceText>> & { en: VoiceText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const voiceText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): VoiceText => pickByLocale(TEXT, locale);
