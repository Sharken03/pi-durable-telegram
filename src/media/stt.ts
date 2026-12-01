export type SttErrorKind = "auth" | "quota" | "unavailable" | "bad_audio";

export class SttError extends Error {
	readonly kind: SttErrorKind;
	constructor(kind: SttErrorKind, message: string) {
		super(message);
		this.name = "SttError";
		this.kind = kind;
	}
}

export type Transcript = { readonly text: string; readonly language?: string };

/** The language to transcribe: one fixed language, or a short list to detect from. Absent: any language is detected. */
export type SttLanguage = { readonly fixed: string } | { readonly detect: readonly string[] };

/** Speech to text; pluggable so another service can replace Deepgram. */
export interface Stt {
	transcribe(bytes: Uint8Array, mime: string, signal: AbortSignal, language?: SttLanguage): Promise<Transcript>;
}

/** One line per failure kind, told to the model next to the saved audio file. */
export function sttFailureText(kind: SttErrorKind): string {
	switch (kind) {
		case "auth":
			return "the speech service rejected the API key (OPENAI_STT_API_KEY or DEEPGRAM_API_KEY).";
		case "quota":
			return "the speech service quota or rate limit is exhausted.";
		case "bad_audio":
			return "the speech service could not decode this audio.";
		default:
			return "the speech service is unavailable.";
	}
}
