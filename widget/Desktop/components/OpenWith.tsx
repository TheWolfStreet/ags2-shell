import app from "$lib/app"

import { type Accessor, createComputed, createState, For } from "ags"
import { Gdk, Gtk } from "ags/gtk4"
import { execAsync } from "ags/process"

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Pango from "gi://Pango"

import { idle } from "$lib/time"
import {
	attempt,
	attempt_async,
	log_error_async,
	log_refusal,
} from "$lib/result"
import { is_not_found_error } from "$lib/files"
import icons from "$lib/icons"
import { base_name, normalize_query } from "$lib/text"
import { ensure_window } from "$lib/windowing"

import { Placeholder } from "widget/shared/Placeholder"

import { desktop_file_by_path, desktop_interaction } from "../desktop_model"

const { KEY_Escape } = Gdk
const { CENTER } = Gtk.Align
const { HORIZONTAL, VERTICAL } = Gtk.Orientation
const { EllipsizeMode } = Pango

type open_with_app = {
	id: string
	name: string
	detail: string
	icon: Gio.Icon | null
	app: Gio.AppInfo
}

export namespace DesktopOpenWith {
	let open_sequence = 0

	export async function open(path: string) {
		const sequence = ++open_sequence
		const generation = desktop_interaction.generation
		const type = await query_content_type(path)
		if (!type || sequence !== open_sequence) return
		if (generation !== desktop_interaction.generation) return
		if (!desktop_file_by_path(path)) return
		if (!desktop_interaction.selected.peek().includes(path)) return

		const recommended = Gio.AppInfo.get_recommended_for_type(type).map(to_entry)
		const seen = new Set(recommended.map((entry) => entry.id))
		const others = Gio.AppInfo.get_all_for_type(type)
			.map(to_entry)
			.filter((entry) => entry.app.should_show() && !seen.has(entry.id))
			.sort((left, right) => left.name.localeCompare(right.name))

		set_file_path(path)
		set_content_type(type)
		set_recommended(recommended)
		set_others(others)
		set_selected_id(preselected_id(type, recommended, others))
		set_query("")
		set_always_use(false)

		ensure_window("desktop-open-with", DesktopOpenWith.Window)?.present()
		idle(() => search_entry?.grab_focus())
	}

	export function Window() {
		return (
			<Gtk.Window
				title="Open File"
				name="desktop-open-with"
				class="desktop-open-with"
				application={app}
				defaultWidth={500}
				defaultHeight={620}
				hideOnClose
				onHide={() => {
					open_sequence++
					set_recommended([])
					set_others([])
					set_selected_id("")
				}}
				iconName={icons.fallback.app}
			>
				<Gtk.EventControllerKey
					onKeyPressed={(_unused, key) => {
						if (key !== KEY_Escape) return false

						hide()
						return true
					}}
				/>
				<box orientation={VERTICAL}>
					<centerbox class="header">
						<button
							$type="start"
							class="cancel"
							label="Cancel"
							onClicked={hide}
						/>
						<label $type="center" class="title" label="Open File" />
						<button
							$type="end"
							class="suggested-action"
							label="Open"
							sensitive={selected_app.as(Boolean)}
							onClicked={open_selected}
						/>
					</centerbox>
					<box class="open-with-body" orientation={VERTICAL}>
						<entry
							class="search"
							placeholderText="Search applications"
							primaryIconName={icons.ui.search}
							text={query}
							onNotifyText={(self) => set_query(self.text)}
							$={(self) => {
								search_entry = self
							}}
						/>
						<label
							class="prompt"
							label={prompt_markup}
							useMarkup
							wrap
							justify={Gtk.Justification.CENTER}
							xalign={0.5}
							halign={CENTER}
						/>
						<Gtk.ScrolledWindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
							<box class="app-list" orientation={VERTICAL}>
								<AppSection
									title="Recommended Apps"
									entries={filtered_recommended}
								/>
								<AppSection title="Other Apps" entries={filtered_others} />
								<Placeholder
									icon_name={icons.ui.search}
									label="No results found"
									visible={has_no_results}
								/>
							</box>
						</Gtk.ScrolledWindow>
						<box class="always-row" orientation={HORIZONTAL}>
							<box orientation={VERTICAL} valign={CENTER} hexpand>
								<label label="Always use for this file type" xalign={0} />
								<label class="detail" label={type_description} xalign={0} />
							</box>
							<switch
								active={always_use}
								valign={CENTER}
								onNotifyActive={(self) => set_always_use(self.active)}
							/>
						</box>
					</box>
				</box>
			</Gtk.Window>
		)
	}
}

const [file_path, set_file_path] = createState("")
const [content_type, set_content_type] = createState("application/octet-stream")
const [recommended, set_recommended] = createState<open_with_app[]>([])
const [others, set_others] = createState<open_with_app[]>([])
const [selected_id, set_selected_id] = createState("")
const [query, set_query] = createState("")
const [always_use, set_always_use] = createState(false)
let search_entry: Gtk.Entry | null = null

const prompt_markup = file_path.as((path) => {
	const name = GLib.markup_escape_text(base_name(path) || path, -1)
	return `Choose an app to open <b>${name}</b>`
})

const type_description = content_type.as((type) =>
	Gio.content_type_get_description(type),
)

const filtered_recommended = createComputed(() => filter_apps(recommended()))
const filtered_others = createComputed(() => filter_apps(others()))

const has_no_results = createComputed(
	() => filtered_recommended().length === 0 && filtered_others().length === 0,
)

const selected_app = createComputed(() => {
	const id = selected_id()
	if (!id) return null
	return (
		filtered_recommended().find((entry) => entry.id === id) ??
		filtered_others().find((entry) => entry.id === id) ??
		null
	)
})

function filter_apps(entries: open_with_app[]): open_with_app[] {
	const needle = normalize_query(query())
	if (!needle) return entries
	return entries.filter((entry) =>
		`${entry.name}\n${entry.detail}`.toLowerCase().includes(needle),
	)
}

function to_entry(info: Gio.AppInfo): open_with_app {
	return {
		id: info.get_id() ?? info.get_name() ?? "unknown",
		name: info.get_name() ?? "Unknown",
		detail: info.get_description() ?? info.get_executable() ?? "",
		icon: info.get_icon(),
		app: info,
	}
}

function preselected_id(
	type: string,
	recommended: open_with_app[],
	others: open_with_app[],
): string {
	const fallback = Gio.AppInfo.get_default_for_type(type, false)?.get_id() ?? ""
	const listed = [...recommended, ...others].some(
		(entry) => entry.id === fallback,
	)
	if (listed) return fallback
	return recommended[0]?.id ?? ""
}

async function query_content_type(path: string) {
	const queried = await attempt_async(() =>
		Gio.File.new_for_path(path).query_info_async(
			"standard::content-type",
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_DEFAULT,
			null,
		),
	)

	if (!queried.ok && is_not_found_error(queried.err)) return null
	if (queried.ok) {
		const type = queried.value.get_content_type()
		if (type) return type
	}
	return Gio.content_type_guess(path, null)[0] ?? "application/octet-stream"
}

function AppRow({ entry }: { entry: open_with_app }) {
	const selected = selected_id.as((id) => id === entry.id)
	return (
		<button
			class={selected.as((active) => `app-option${active ? " selected" : ""}`)}
			onClicked={() => set_selected_id(entry.id)}
		>
			<box orientation={HORIZONTAL}>
				{entry.icon ? (
					<image gicon={entry.icon} pixelSize={32} />
				) : (
					<image iconName={icons.fallback.app} pixelSize={32} useFallback />
				)}
				<label
					label={entry.name}
					xalign={0}
					hexpand
					ellipsize={EllipsizeMode.END}
				/>
			</box>
		</button>
	)
}

function AppSection({
	title,
	entries,
}: {
	title: string
	entries: Accessor<open_with_app[]>
}) {
	const visible = entries.as((list) => list.length > 0)
	return (
		<>
			<label class="section" label={title} xalign={0} visible={visible} />
			<box class="app-rows" orientation={VERTICAL} visible={visible}>
				<For each={entries}>{(entry) => <AppRow entry={entry} />}</For>
			</box>
		</>
	)
}

function open_selected() {
	const entry = selected_app.peek()
	if (!entry) return

	const target = Gio.File.new_for_path(file_path.peek())
	const launched = log_refusal(
		attempt(() => entry.app.launch([target], null)),
		`desktop.open_with: Failed to launch ${target.get_path()}`,
		"launch returned false",
	)
	if (!launched) return

	log_refusal(
		attempt(() => entry.app.set_as_last_used_for_type(content_type.peek())),
		"desktop.open_with: Failed to record last used application",
		"operation returned false",
	)
	if (always_use.peek()) set_as_default(entry)
	hide()
}

function set_as_default(entry: open_with_app) {
	const type = content_type.peek()
	const failure = `desktop.open_with: Failed to set default for ${type}`
	const updated = attempt(() => entry.app.set_as_default_for_type(type))
	if (updated.ok && updated.value) return
	if (!entry.id.endsWith(".desktop")) {
		log_refusal(updated, failure, "set_as_default_for_type returned false")
		return
	}

	log_error_async(
		attempt_async(() => execAsync(["gio", "mime", type, entry.id])),
		failure,
	)
}

function hide() {
	app.get_window("desktop-open-with")?.hide()
}
