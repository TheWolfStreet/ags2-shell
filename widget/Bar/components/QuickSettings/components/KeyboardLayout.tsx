import { createExternal } from "ags"

import { hyprland, hyprland_query } from "$lib/hyprland"
import { is_record } from "$lib/json"
import { err, log_error, ok, type result } from "$lib/result"

export function KeyboardLayout() {
	return <label label={keyboard_layout} />
}

const layout_codes: Record<string, string> = {
	english: "en",
	russian: "ru",
	hebrew: "he",
	arabic: "ar",
	chinese: "zh",
	japanese: "ja",
	korean: "ko",
	french: "fr",
	german: "de",
	spanish: "es",
	italian: "it",
	portuguese: "pt",
	dutch: "nl",
	polish: "pl",
	turkish: "tr",
	greek: "el",
	ukrainian: "uk",
	czech: "cs",
	slovak: "sk",
	hungarian: "hu",
	romanian: "ro",
	bulgarian: "bg",
	croatian: "hr",
	serbian: "sr",
	slovene: "sl",
	latvian: "lv",
	lithuanian: "lt",
	estonian: "et",
	finnish: "fi",
	swedish: "sv",
	norwegian: "no",
	danish: "da",
	icelandic: "is",
	thai: "th",
	vietnamese: "vi",
	hindi: "hi",
	bengali: "bn",
	tamil: "ta",
	telugu: "te",
	urdu: "ur",
	persian: "fa",
	farsi: "fa",
	malayalam: "ml",
	malagasy: "mg",
	malay: "ms",
	swahili: "sw",
	yoruba: "yo",
	zulu: "zu",
	amharic: "am",
	mongolian: "mn",
	khmer: "km",
	lao: "lo",
	burmese: "my",
	welsh: "cy",
	irish: "ga",
	basque: "eu",
	catalan: "ca",
	galician: "gl",
	albanian: "sq",
	macedonian: "mk",
	bosnian: "bs",
	montenegrin: "cnr",
	belarusian: "be",
	azerbaijani: "az",
	georgian: "ka",
	armenian: "hy",
	kazakh: "kk",
	kyrgyz: "ky",
	uzbek: "uz",
	tajik: "tg",
	turkmen: "tk",
	pashto: "ps",
	dari: "prs",
	kurdish: "ku",
	afrikaans: "af",
	akan: "ak",
	bambara: "bm",
	berber: "ber",
	chuvash: "cv",
	esperanto: "eo",
	ewe: "ee",
	faroese: "fo",
	filipino: "fil",
	friulian: "fur",
	fulah: "ff",
	gagauz: "gag",
	igbo: "ig",
	ido: "io",
	indonesian: "id",
	inuktitut: "iu",
	javanese: "jv",
	kannada: "kn",
	kanuri: "kr",
	kashmiri: "ks",
	kikuyu: "ki",
	kinyarwanda: "rw",
	komi: "kv",
	maltese: "mt",
	maori: "mi",
	marathi: "mr",
	northern: "se",
	yakut: "sah",
	abkhazian: "ab",
	asturian: "ast",
	avatime: "avt",
	cherokee: "chr",
	crimean: "crh",
	dhivehi: "dv",
}

function layout_code(keymap: string): string {
	const name = keymap.trim().split(/[\s(]/)[0].toLowerCase()
	return layout_codes[name] || name || "unk"
}

function main_keyboard(devices: unknown): Record<string, unknown> | null {
	if (!is_record(devices) || !Array.isArray(devices.keyboards)) return null

	for (const keyboard of devices.keyboards)
		if (is_record(keyboard) && keyboard.main) return keyboard
	return null
}

function keymap_code(keyboard: Record<string, unknown>): result<string> {
	if (typeof keyboard.active_keymap !== "string")
		return err("Main keyboard has no active keymap")

	const keymap = keyboard.active_keymap.trim().toLowerCase()
	if (!keymap || keymap === "error" || keymap === "none")
		return err(`Invalid main keyboard layout: ${keymap}`)
	return ok(layout_code(keymap))
}

async function query_keyboard_layout(): Promise<result<string>> {
	const devices = await hyprland_query("devices")
	if (!devices.ok) return devices

	const keyboard = main_keyboard(devices.value.data)
	if (!keyboard) return err("No main keyboard layout")
	return keymap_code(keyboard)
}

const keyboard_layout = createExternal("", (set) => {
	let revision = 0

	async function refresh() {
		const current = ++revision
		const layout = await query_keyboard_layout()
		if (current !== revision) return

		if (log_error(layout, "keyboard_layout.read: Failed to read layout"))
			set(layout.value)
	}

	void refresh()
	const handler = hyprland.connect("keyboard-layout", () => void refresh())
	return () => {
		revision++
		hyprland.disconnect(handler)
	}
})
