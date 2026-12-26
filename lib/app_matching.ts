import { createBinding } from "ags"

import type AstalApps from "gi://AstalApps"
import type AstalHyprland from "gi://AstalHyprland"
import GLib from "gi://GLib"

import { attempt, log_error } from "$lib/result"
import { base_name, desktop_stem } from "$lib/text"

type window_client = Pick<
	AstalHyprland.Client,
	"class" | "initialClass" | "title" | "initialTitle"
>

export function client_identity(client: AstalHyprland.Client): window_client {
	return {
		class: createBinding(client, "class")(),
		initialClass: createBinding(client, "initialClass")(),
		title: createBinding(client, "title")(),
		initialTitle: createBinding(client, "initialTitle")(),
	}
}

const metadata = new WeakMap<
	AstalApps.Application,
	{ classes: (string | undefined)[]; name: string | undefined }
>()

function app_metadata(app: AstalApps.Application) {
	const cached = metadata.get(app)
	if (cached) return cached

	const entry = app.get_entry()?.toLowerCase()
	const exec = app.get_executable()?.trim()
	let command: string | undefined = exec?.split(/\s/)[0]

	if (exec?.startsWith('"')) {
		const parsed = attempt(() => GLib.shell_parse_argv(exec))
		log_error(parsed, `apps: Failed to parse Exec for ${entry}`)
		command = parsed.ok && parsed.value[0] ? parsed.value[1]?.[0] : undefined
	}

	const fields = {
		classes: [
			app.get_wm_class()?.toLowerCase(),
			entry,
			entry === undefined ? undefined : desktop_stem(entry),
			command ? base_name(command).toLowerCase() : undefined,
		],
		name: app.get_name()?.trim().toLowerCase(),
	}

	metadata.set(app, fields)
	return fields
}

const title_separators = [" - ", " | ", " \u2014 "]

function normalized(values: (string | null | undefined)[]) {
	return values.map((value) => value?.trim().toLowerCase())
}

function match_by_class(
	apps: readonly AstalApps.Application[],
	client: window_client,
): AstalApps.Application | null {
	const classes = normalized([client.class, client.initialClass]).filter(
		Boolean,
	)
	let match: AstalApps.Application | null = null
	let priority = Infinity

	for (const app of apps) {
		const fields = app_metadata(app).classes

		for (let index = 0; index < fields.length && index < priority; index++) {
			const value = fields[index]
			if (!value || !classes.includes(value)) continue
			if (index === 0) return app

			priority = index
			match = app
		}
	}
	return match
}

function title_names(title: string | undefined, name: string): boolean {
	if (title === name) return true
	return title_separators.some(
		(separator) =>
			title?.startsWith(name + separator) || title?.endsWith(separator + name),
	)
}

function match_by_title(
	apps: readonly AstalApps.Application[],
	client: window_client,
): AstalApps.Application | null {
	const titles = normalized([client.title, client.initialTitle])
	let match: AstalApps.Application | null = null

	for (const app of apps) {
		const name = app_metadata(app).name
		if (!name || name.length < 4) continue
		if (!titles.some((title) => title_names(title, name))) continue
		if (match) return null

		match = app
	}
	return match
}

export function match_client_app(
	apps: readonly AstalApps.Application[],
	client: window_client,
): AstalApps.Application | null {
	return match_by_class(apps, client) ?? match_by_title(apps, client)
}
