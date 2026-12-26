export function base_name(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1)
}

export function normalize_query(text: string): string {
	return text.trim().toLowerCase()
}

export function desktop_stem(name: string): string {
	return name.replace(/\.desktop$/i, "")
}

export function is_launcher_path(path: string): boolean {
	return path.toLowerCase().endsWith(".desktop")
}

export function describe_exit(code: number, signaled: boolean): string {
	return `${signaled ? "signal" : "status"} ${code}`
}

export function icon_tooltip(icon: string): string {
	if (!icon) return "Choose icon"
	return base_name(icon)
}

function longest_fit(limit: number, fits: (count: number) => boolean): number {
	let count = 0
	while (count < limit && fits(count + 1)) count++
	return count
}

export function fit_two_lines(
	name: string,
	fits: (line: string) => boolean,
): { text: string; shortened: boolean } {
	const text = name.replace(/[\n\r\u2028\u2029]+/g, " ")
	const flattened = text !== name
	if (fits(text)) return { text, shortened: flattened }

	const segments = [...new Intl.Segmenter().segment(text)]
	const characters = segments.map(({ segment }) => segment)
	const join = (start: number, end?: number) =>
		characters.slice(start, end).join("").trim()

	const widest = longest_fit(characters.length, (count) => fits(join(0, count)))
	if (!widest) return { text: fits("…") ? "…" : "", shortened: true }

	const last_break = (at_break: (index: number) => boolean) => {
		for (let index = widest; index > widest / 3; index--)
			if (at_break(index)) return index
		return null
	}
	const word_end =
		last_break((index) => /[\s_-]/.test(characters[index - 1])) ??
		last_break((index) => characters[index] === ".") ??
		widest

	for (const split of [word_end, widest])
		if (fits(join(split)))
			return { text: `${join(0, split)}\n${join(split)}`, shortened: flattened }

	const rest = characters.length - word_end
	const shorten = (kept: number) => {
		const head = word_end + Math.floor(kept / 2)
		const tail = characters.length - Math.ceil(kept / 2)
		return `${join(word_end, head)}…${join(tail)}`
	}
	const kept = longest_fit(rest - 1, (count) => fits(shorten(count)))
	const second = shorten(kept)
	return {
		text: fits(second) ? `${join(0, word_end)}\n${second}` : join(0, word_end),
		shortened: true,
	}
}
