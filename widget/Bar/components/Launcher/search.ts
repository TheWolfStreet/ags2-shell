import { normalize_query } from "$lib/text"

export function rank_apps<T>(
	index: Array<{ app: T; name: string }>,
	query: string,
	limit: number,
): T[] {
	const normalized = normalize_query(query)
	if (!normalized || !Number.isFinite(limit) || limit < 0) return []

	const count = limit === 0 ? 9 : Math.floor(limit)
	const matches: { app: T; name: string; match: number }[] = []

	for (const { app, name } of index) {
		const match = name.indexOf(normalized)
		if (match >= 0) matches.push({ app, name, match })
	}
	return matches
		.sort(
			(left, right) =>
				left.match - right.match || left.name.localeCompare(right.name),
		)
		.slice(0, count)
		.map((item) => item.app)
}

export function display_apps<T>(apps: T[], bottom: boolean) {
	if (bottom) return [...apps].reverse()
	return apps
}
