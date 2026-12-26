import test from "node:test"
import assert from "node:assert/strict"

import { load_module } from "../load_module.ts"

const search = await load_module("widget/Bar/components/Launcher/search.ts")

function rank_apps<T>(
	index: Array<{ app: T; name: string }>,
	query: string,
	limit: number,
): T[] {
	return Array.from(search.rank_apps(index, query, limit) as Iterable<T>)
}

function display_apps<T>(apps: T[], bottom: boolean): T[] {
	return Array.from(search.display_apps(apps, bottom) as Iterable<T>)
}

test("query changes reorder existing results and preserve distinct desktop entries", () => {
	const index = [
		{ app: { id: "native.desktop" }, name: "ab" },
		{ app: { id: "flatpak.desktop" }, name: "ba" },
		{ app: { id: "second-native.desktop" }, name: "ab" },
	]
	assert.deepEqual(
		rank_apps(index, "a", 9).map((app) => app.id),
		["native.desktop", "second-native.desktop", "flatpak.desktop"],
	)
	assert.deepEqual(
		rank_apps(index, "b", 9).map((app) => app.id),
		["flatpak.desktop", "native.desktop", "second-native.desktop"],
	)
})

test("bottom display order reverses a copy of the ranking", () => {
	const results = rank_apps(
		[
			{ app: "ab", name: "ab" },
			{ app: "ba", name: "ba" },
		],
		"a",
		9,
	)
	assert.deepEqual(display_apps(results, false), ["ab", "ba"])
	assert.deepEqual(display_apps(results, true), ["ba", "ab"])
	assert.deepEqual(results, ["ab", "ba"])
})

test("zero preserves the legacy nine-result fallback and explicit counts are honored", () => {
	const index = [
		{ app: "one", name: "app one" },
		{ app: "two", name: "app two" },
	]
	assert.deepEqual(rank_apps(index, "app", 0), ["one", "two"])
	assert.deepEqual(rank_apps(index, "app", 1), ["one"])
	assert.deepEqual(rank_apps(index, "  ", 9), [])

	const catalog = Array.from({ length: 20 }, (_value, index) => ({
		app: index,
		name: `app ${String(index).padStart(2, "0")}`,
	}))
	assert.equal(rank_apps(catalog, "app", 0).length, 9)
	assert.equal(rank_apps(catalog, "app", 15).length, 15)
	assert.equal(rank_apps(catalog, "app", 100).length, catalog.length)
	assert.deepEqual(rank_apps(catalog, "app", -1), [])
	assert.deepEqual(rank_apps(catalog, "app", Number.POSITIVE_INFINITY), [])
})
