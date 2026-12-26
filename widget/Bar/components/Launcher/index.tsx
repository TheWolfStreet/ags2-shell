import app from "$lib/app"

import {
	type Accessor,
	createBinding,
	createComputed,
	createState,
	For,
	onCleanup,
	onMount,
	With,
} from "ags"
import { Astal, Gtk, Gdk } from "ags/gtk4"

import AstalApps from "gi://AstalApps"

import { launch_app } from "$lib/app_launch"
import { log_error_async } from "$lib/result"
import { debounce } from "$lib/time"
import icons from "$lib/icons"

import { applications } from "$service/application_catalog"

import options, {
	scale_factor,
	shows_favorites,
	slide_for_position,
} from "$shell/options"

import { scaled_token_overrides } from "style/runtime_css"

import { ApplicationIcon } from "widget/shared/ApplicationIcon"
import { Placeholder } from "widget/shared/Placeholder"
import { PopupWindow, type PopupWindowImpl } from "widget/shared/PopupWindow"

import { PanelButton } from "../PanelButton"
import { rank_apps, display_apps } from "./search"

const { OVERLAY } = Astal.Layer
const { NORMAL } = Astal.Exclusivity

const { VERTICAL } = Gtk.Orientation
const { CENTER, END } = Gtk.Align
const { LEFT } = Gtk.Justification
const { ALT_MASK } = Gdk.ModifierType

const digit_keys = [
	Gdk.KEY_1,
	Gdk.KEY_2,
	Gdk.KEY_3,
	Gdk.KEY_4,
	Gdk.KEY_5,
	Gdk.KEY_6,
	Gdk.KEY_7,
	Gdk.KEY_8,
	Gdk.KEY_9,
] as const
const window_name = "launcher"

const { position } = options.launcher

const launcher_scale = createComputed(() =>
	scale_factor(options.launcher.scale),
)

const icon_size = createComputed(() =>
	Math.round(64 * scale_factor() * launcher_scale()),
)

const is_on_bottom = position.as((edge) => edge === "bottom-center")

const app_transition = position.as(slide_for_position)

let entry: Gtk.Entry | null = null
const [text, set_text] = createState("")
const favorites = createBinding(applications, "favorites")
const all_apps = createBinding(applications, "list")

const search_index = createComputed(() =>
	all_apps().map((candidate) => ({
		app: candidate,
		name: candidate.get_name().toLowerCase(),
	})),
)

const ranked_apps = createComputed(() =>
	rank_apps(search_index(), text(), options.launcher.apps.max()),
)

const displayed_apps = createComputed(() =>
	display_apps(ranked_apps(), is_on_bottom()),
)

const app_by_entry = createComputed(
	() =>
		new Map(all_apps().map((candidate) => [candidate.get_entry(), candidate])),
)

const [visual_entries, set_visual_entries] = createState<string[]>([])
const show_favorites = createComputed(
	() => !text() && shows_favorites(options.favorites.location(), "launcher"),
)

const not_found = createComputed(() => !!text().trim() && !ranked_apps().length)

const launcher_css = createComputed(() => {
	const scale = launcher_scale()
	const margin = options.launcher.margin() * scale_factor() * scale
	return [
		is_on_bottom() ? `margin-bottom: ${margin}pt;` : `margin-top: ${margin}pt;`,
		scaled_token_overrides(scale),
		`--scale: ${scale_factor() * scale};`,
	].join("")
})

export namespace Launcher {
	export function set_search_query(query: string) {
		const window = app.get_window(window_name) as PopupWindowImpl | undefined
		if (!window) return

		window.set_requested_visible(true)
		set_text(query)
		entry?.grab_focus()
	}

	export function Button() {
		return (
			<PanelButton target_window={window_name}>
				<box class="launcher horizontal">
					<image iconName={options.bar.launcher.icon} useFallback />
				</box>
			</PanelButton>
		)
	}

	export function Window() {
		const existing = app.get_window(window_name)
		if (existing) return existing

		return (
			<PopupWindow
				name={window_name}
				application={app}
				layout={position}
				layer={OVERLAY}
				exclusivity={NORMAL}
				on_key={(keyval, modifiers) => {
					if ((modifiers & ALT_MASK) !== ALT_MASK) return

					const rank = digit_keys.indexOf(keyval as (typeof digit_keys)[number])
					if (rank < 0) return

					if (visual_entries.peek().length) launch_ranked(rank)
					else if (show_favorites.peek()) launch(favorites.peek()[rank])
				}}
				onNotifyVisible={(self) => {
					if (self.visible) entry?.grab_focus()
					else set_text("")
				}}
			>
				<With value={is_on_bottom}>
					{(bottom) => {
						const sections = [
							SearchEntry,
							NotFound,
							Favorites,
							Results,
							WidestRow,
						]
						if (bottom) sections.reverse()
						return (
							<box class="launcher" orientation={VERTICAL} css={launcher_css}>
								{sections.map((Section) => (
									<Section />
								))}
							</box>
						)
					}}
				</With>
			</PopupWindow>
		) as Gtk.Window
	}
}

function launch(candidate?: AstalApps.Application) {
	if (!candidate) return

	app.get_window(window_name)?.hide()
	log_error_async(
		launch_app(candidate),
		"launcher: Could not launch application",
	)
}

function launch_ranked(rank: number) {
	const id = visual_entries.peek()[rank]
	if (id) launch(app_by_entry.peek().get(id))
}

function SearchEntry() {
	onCleanup(() => {
		entry = null
	})

	return (
		<entry
			text={text}
			placeholderText="Search"
			primaryIconName={icons.ui.search}
			onNotifyText={(self) => set_text(self.get_text())}
			onActivate={() => launch_ranked(0)}
			$={(self) => {
				entry = self
			}}
		/>
	)
}

function NotFound() {
	return (
		<revealer
			halign={CENTER}
			revealChild={not_found}
			transitionType={app_transition}
			transitionDuration={options.transition.duration}
		>
			<Placeholder
				icon_name={icons.ui.search}
				icon_size={icon_size}
				label="No results found"
			/>
		</revealer>
	)
}

function Favorites() {
	return (
		<revealer
			revealChild={show_favorites}
			transitionType={app_transition}
			transitionDuration={options.transition.duration}
		>
			<box orientation={VERTICAL}>
				<Gtk.Separator visible={is_on_bottom.as((bottom) => !bottom)} />
				<box class="quicklaunch horizontal">
					<For each={favorites}>
						{(favorite) => (
							<button
								tooltipText={favorite.get_name()}
								onClicked={() => launch(favorite)}
								hexpand
							>
								<ApplicationIcon
									icon={favorite.get_icon_name()}
									size={icon_size}
								/>
							</button>
						)}
					</For>
				</box>
				<Gtk.Separator visible={is_on_bottom} />
			</box>
		</revealer>
	)
}

function Results() {
	let box: Gtk.Box

	const [row_ids, set_row_ids] = createState([...app_by_entry.peek().keys()])
	const entries = displayed_apps.as((apps) =>
		apps.map((candidate) => candidate.get_entry()),
	)

	function update() {
		const ordered = entries.peek()
		const by_id = new Map(rows(box).map((row) => [row.get_name(), row]))
		let previous: Gtk.Revealer | null = null

		for (const id of ordered) {
			const row = by_id.get(id)
			if (!row) continue

			if (is_collapsed(row)) box.reorder_child_after(row, previous)
			previous = row
		}

		const wanted = new Set(ordered)
		for (const [id, row] of by_id) row.set_reveal_child(wanted.has(id))

		const visual = child_names(box)
			.filter((id) => wanted.has(id))
			.slice(0, digit_keys.length)
		if (!same_order(visual, visual_entries.peek())) set_visual_entries(visual)
	}

	const refresh = debounce(0, update)
	let unsubscribe_entries: (() => void) | undefined
	let unsubscribe_catalog: (() => void) | undefined

	onMount(() => {
		unsubscribe_catalog = app_by_entry.subscribe(() => {
			const next = [...app_by_entry.peek().keys()]
			if (!same_members(next, row_ids.peek()))
				set_row_ids(retained_order(child_names(box), next))

			refresh.call()
		})

		unsubscribe_entries = entries.subscribe(update)
		update()
	})

	onCleanup(() => {
		unsubscribe_entries?.()
		unsubscribe_catalog?.()
		refresh.cancel()
	})
	return (
		<box
			orientation={VERTICAL}
			$={(self) => {
				box = self
			}}
		>
			<For each={row_ids}>
				{(id) => {
					const candidate = app_by_entry.peek().get(id)!
					const current = app_by_entry.as((apps) => apps.get(id) ?? candidate)
					return (
						<AppEntry
							candidate={current}
							hint={visual_entries.as((ids) => shortcut_hint(ids.indexOf(id)))}
						/>
					)
				}}
			</For>
		</box>
	)
}

function is_collapsed(row: Gtk.Revealer) {
	if (row.get_reveal_child() || row.get_child_revealed()) return false
	return row.get_height() === 0
}

function rows(box: Gtk.Widget) {
	const children: Gtk.Revealer[] = []
	for (let row = box.get_first_child(); row; row = row.get_next_sibling())
		children.push(row as Gtk.Revealer)
	return children
}

function child_names(box: Gtk.Widget) {
	return rows(box).map((row) => row.get_name())
}

function same_order(left: string[], right: string[]) {
	if (left.length !== right.length) return false
	return left.every((id, index) => id === right[index])
}

function same_members(next: string[], current: string[]) {
	if (next.length !== current.length) return false

	const wanted = new Set(next)
	return current.every((id) => wanted.has(id))
}

function retained_order(children: string[], next: string[]) {
	const pending = new Set(next)
	const ids: string[] = []
	for (const id of [...children, ...next]) if (pending.delete(id)) ids.push(id)
	return ids
}

function shortcut_hint(rank: number) {
	if (rank < 0 || rank >= digit_keys.length) return ""
	return `󰘳 ${rank + 1}`
}

function WidestRow() {
	function stacked(label: (candidate: AstalApps.Application) => string) {
		return all_apps.as((apps) => apps.map(label).join("\n"))
	}

	return (
		<revealer
			transitionType={app_transition}
			revealChild={false}
			visible={all_apps.as((apps) => apps.length > 0)}
		>
			<button class="app-item" focusable={false}>
				<box>
					<box class="application-icon" widthRequest={icon_size} />
					<box orientation={VERTICAL}>
						<label
							class="title"
							label={stacked((candidate) => candidate.name)}
						/>
						<label
							class="description"
							wrap
							maxWidthChars={30}
							label={stacked((candidate) => candidate.description)}
						/>
					</box>
					<label
						class="launch-hint"
						label={digit_keys.map((_, rank) => shortcut_hint(rank)).join("\n")}
					/>
				</box>
			</button>
		</revealer>
	)
}

function AppEntry({
	candidate,
	hint,
}: {
	candidate: Accessor<AstalApps.Application>
	hint: Accessor<string>
}) {
	const [ready, set_ready] = createState(false)
	return (
		<revealer
			name={candidate.peek().get_entry()}
			revealChild={false}
			transitionType={app_transition}
			transitionDuration={options.transition.duration}
			$={(row) => {
				const handler = row.connect("notify::reveal-child", () => {
					if (row.get_reveal_child()) set_ready(true)
				})
				onCleanup(() => row.disconnect(handler))
			}}
		>
			<box orientation={VERTICAL}>
				<With value={ready}>
					{(mounted) =>
						mounted ? (
							<box orientation={VERTICAL}>
								<Gtk.Separator visible={is_on_bottom.as((bottom) => !bottom)} />
								<button class="app-item" onClicked={() => launch(candidate())}>
									<box>
										<ApplicationIcon
											icon={candidate.as((application) =>
												application.get_icon_name(),
											)}
											size={icon_size}
										/>
										<box valign={CENTER} orientation={VERTICAL}>
											<label
												class="title"
												hexpand
												xalign={0}
												label={candidate.as((application) => application.name)}
											/>
											<label
												class="description"
												hexpand
												wrap
												maxWidthChars={30}
												justify={LEFT}
												valign={CENTER}
												xalign={0}
												visible={candidate.as(
													(application) => !!application.description,
												)}
												label={candidate.as(
													(application) => application.description ?? "",
												)}
											/>
										</box>
										<label
											class="launch-hint"
											hexpand
											halign={END}
											label={hint}
										/>
									</box>
								</button>
								<Gtk.Separator visible={is_on_bottom} />
							</box>
						) : null
					}
				</With>
			</box>
		</revealer>
	)
}
