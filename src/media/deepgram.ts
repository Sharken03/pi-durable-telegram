import { type Stt, SttError, type SttErrorKind, type SttLanguage, type Transcript } from "./stt.ts";

export const DEFAULT_DEEPGRAM_MODEL = "nova-3";

/**
 * The prerecorded endpoint for `model` (`DEEPGRAM_MODEL`; nova-2 keeps profanity, nova-3 masks some). The language
 * part is added per request (`languageQuery`).
 */
export function deepgramEndpoint(model: string = DEFAULT_DEEPGRAM_MODEL): string {
	return `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(model)}&smart_format=true`;
}
const TIMEOUT_MS = 60_000;

type DeepgramResponse = {
	results?: { channels?: { detected_language?: string; alternatives?: { transcript?: string }[] }[] };
};

/**
 * Deepgram prerecorded transcription (nova-3 by default, smart formatting): a fixed language, or detection from a list
 * or from all.
 */
export function createDeepgramStt(apiKey: string, fetchImpl: typeof fetch = fetch, endpoint = deepgramEndpoint()): Stt {
	return {
		async transcribe(bytes, mime, signal, language): Promise<Transcript> {
			const combined = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
			let response: Response;
			try {
				response = await fetchImpl(`${endpoint}${languageQuery(language)}`, {
					method: "POST",
					headers: { Authorization: `Token ${apiKey}`, "Content-Type": mime },
					body: bytes,
					signal: combined,
				});
			} catch {
				throw new SttError("unavailable", "speech service unreachable");
			}
			if (!response.ok) throw new SttError(kindForStatus(response.status), `speech service HTTP ${response.status}`);
			const transcript = parseTranscript(await response.json().catch(() => undefined));
			// A fixed language comes back without detected_language; the caller still learns which language it was.
			if (language !== undefined && "fixed" in language && transcript.language === undefined)
				return { ...transcript, language: language.fixed };
			return transcript;
		},
	};
}

/** Deepgram's query for the language: `language=da`, or `detect_language=da&detect_language=en`, or plain detection. */
export function languageQuery(language: SttLanguage | undefined): string {
	if (language === undefined) return "&detect_language=true";
	if ("fixed" in language) return `&language=${encodeURIComponent(language.fixed)}`;
	return language.detect.map((code) => `&detect_language=${encodeURIComponent(code)}`).join("");
}

export function kindForStatus(status: number): SttErrorKind {
	if (status === 401 || status === 403) return "auth";
	if (status === 402 || status === 429) return "quota";
	if (status === 400 || status === 415 || status === 422) return "bad_audio";
	return "unavailable";
}

export function parseTranscript(body: unknown): Transcript {
	const channel = (body as DeepgramResponse | undefined)?.results?.channels?.[0];
	if (channel === undefined) throw new SttError("unavailable", "speech service returned no result");
	const text = (channel.alternatives?.[0]?.transcript ?? "").trim();
	const language = channel.detected_language;
	return language === undefined ? { text } : { text, language };
}
