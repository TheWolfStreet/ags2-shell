import app from "$lib/app"

import { Gdk, Gtk } from "ags/gtk4"
import { createBinding, createComputed, createEffect, onCleanup } from "ags"

import Gio from "gi://Gio"

import {
	clear_wallpaper,
	ensure_wallpaper_preview,
	set_wallpaper,
	wallpaper_path,
	wallpaper_preview,
	wallpaper_revision,
} from "$lib/wallpaper"
import { file_exists, file_size } from "$lib/files"
import { fallback_monitor_width } from "$lib/windowing"
import icons from "$lib/icons"
import { notify } from "$lib/notification_daemon"
import { attempt, err, log_error } from "$lib/result"
import { create_display_texture, blank_texture } from "$lib/textures"
import { is_dialog_dismissed, type maybe_accessor } from "$lib/gtk"
import { type Opt, is_changed } from "$lib/option_schema"

import { asusctl } from "$service/asusctl"

import options, { scaled } from "$shell/options"

import { Placeholder } from "widget/shared/Placeholder"

import { Setter, type setter_props } from "./Setter"

const { START, CENTER, END } = Gtk.Align
const { VERTICAL } = Gtk.Orientation
const { COVER } = Gtk.ContentFit
const { CROSSFADE } = Gtk.RevealerTransitionType

type page_props = {
	children?: JSX.Element | Array<JSX.Element>
}

type group_props = {
	title: maybe_accessor<string>
	visible?: maybe_accessor<boolean>
	children?: JSX.Element | Array<JSX.Element>
}

type row_props = setter_props & {
	title: string
	note?: string
}

const {
	autotheme,
	font,
	theme,
	transition,
	bar,
	desktop,
	dock,
	taskbar,
	favorites,
	launcher,
	overview,
	powermenu,
	notifications,
	osd,
	hyprland,
	tmux,
	asus,
} = options

const {
	scheme,
	shadows,
	blur,
	neumorphic,
	transparency,
	padding,
	spacing,
	roundness,
	widget,
	border,
} = theme

export type settings_page = {
	name: string
	icon_name: string
	widget: Gtk.Widget
}

function Page({ children = [] }: page_props) {
	return (
		<Gtk.ScrolledWindow
			class="page"
			css={scaled(300).as((px) => `min-height: ${px}px;`)}
		>
			<box class="page-content" vexpand orientation={VERTICAL}>
				{children}
			</box>
		</Gtk.ScrolledWindow>
	) as Gtk.ScrolledWindow
}

async function save_wallpaper(path: string | null) {
	const saved = path
		? await set_wallpaper(path)
		: err("Select a wallpaper with a local file path")
	if (log_error(saved, "wallpaper.dialog: Failed to set wallpaper")) return
	log_error(
		await notify({
			app_name: "Wallpaper",
			summary: "Could not set wallpaper",
			body: String(saved.err),
			urgency: "critical",
		}),
		"wallpaper.dialog: Failed to send notification",
	)
}

function largest_monitor_pixels() {
	if (!Gdk.Display.get_default()) return fallback_monitor_width

	let largest = 0
	for (const monitor of app.get_monitors()) {
		const { width, height } = monitor.get_geometry()
		largest = Math.max(
			largest,
			Math.ceil(Math.max(width, height) * monitor.get_scale()),
		)
	}
	return largest || fallback_monitor_width
}

function WallpaperChooser() {
	const is_set = wallpaper_revision.as(() => {
		const size = file_size(wallpaper_path)
		return size.ok && size.value > 0
	})

	function refresh_preview() {
		return ensure_wallpaper_preview(largest_monitor_pixels())
	}
	refresh_preview()
	onCleanup(wallpaper_revision.subscribe(refresh_preview))

	const open_dialog = create_wallpaper_dialog()

	return (
		<box class="row">
			<overlay
				cursor={Gdk.Cursor.new_from_name("pointer", null)}
				tooltipText={is_set.as((set) => (set ? "Middle-click to clear" : ""))}
			>
				<Gtk.GestureClick button={Gdk.BUTTON_PRIMARY} onPressed={open_dialog} />
				<Gtk.GestureClick
					button={Gdk.BUTTON_MIDDLE}
					onPressed={clear_wallpaper}
				/>
				<revealer
					transitionDuration={options.transition.duration.as(
						(value) => value * 4,
					)}
					revealChild={is_set.as((set) => !set)}
					transitionType={CROSSFADE}
					$type="overlay"
				>
					<Placeholder
						icon_name={icons.missing}
						label="Click here to set wallpaper"
					/>
				</revealer>
				<Gtk.Picture
					class="preview"
					hexpand
					vexpand
					canShrink
					contentFit={COVER}
					$={(self) =>
						createEffect(() => {
							const texture = create_display_texture(
								wallpaper_preview() ?? "",
								largest_monitor_pixels(),
							)
							function update() {
								self.paintable = texture.peek() ?? blank_texture()
							}
							update()
							onCleanup(texture.subscribe(update))
						})
					}
				/>
			</overlay>
		</box>
	)
}

function create_wallpaper_dialog() {
	let dialog: Gtk.FileDialog | null = null
	let dialog_open = false

	function ensure_dialog() {
		if (dialog) return dialog

		dialog = new Gtk.FileDialog({ title: "Set wallpaper", modal: true })
		const filter = new Gtk.FileFilter()
		filter.set_name("Images")
		filter.add_mime_type("image/*")
		dialog.set_default_filter(filter)
		return dialog
	}

	function apply_choice(chooser: Gtk.FileDialog, response: Gio.AsyncResult) {
		const chosen = attempt(
			() => chooser.open_finish(response)?.get_path() ?? null,
		)
		if (!chosen.ok) {
			if (!is_dialog_dismissed(chosen.err))
				log_error(chosen, "wallpaper.dialog: Failed to choose wallpaper")
			return
		}

		void save_wallpaper(chosen.value)
	}

	function open_dialog() {
		if (dialog_open) return

		dialog_open = true

		const opened = attempt(() => {
			const chooser = ensure_dialog()
			if (file_exists(wallpaper_path))
				chooser.set_initial_file(Gio.File.new_for_path(wallpaper_path))
			chooser.open(null, null, (_source, response) => {
				dialog_open = false
				if (response) apply_choice(chooser, response)
			})
		})
		if (opened.ok) return

		dialog_open = false
		log_error(opened, "wallpaper.dialog: Failed to open wallpaper chooser")
	}

	return open_dialog
}

const option_by_row = new WeakMap<object, Opt<any>>()

function collect_row_options(children: JSX.Element | JSX.Element[]) {
	return (Array.isArray(children) ? children : [children])
		.map((child) =>
			child && typeof child === "object" ? option_by_row.get(child) : undefined,
		)
		.filter((opt): opt is Opt<any> => opt !== undefined)
}

function Group({ title, visible = true, children = [] }: group_props) {
	const group_options = collect_row_options(children)
	const any_changed =
		group_options.length > 0
			? createComputed(() => group_options.some(is_changed))
			: false

	function reset_group() {
		group_options.forEach((opt) => opt.reset())
	}
	return (
		<box class="group" orientation={VERTICAL} visible={visible}>
			<centerbox class="header" valign={CENTER}>
				<label
					class="title"
					$type="start"
					halign={START}
					valign={END}
					label={title}
				/>
				<button
					class="reset"
					$type="end"
					halign={END}
					onClicked={reset_group}
					sensitive={any_changed}
				>
					<image iconName={icons.ui.refresh} useFallback />
				</button>
			</centerbox>
			<box orientation={VERTICAL}>{children}</box>
		</box>
	)
}

function Row({ opt, title, note, choices }: row_props) {
	const changed = createComputed(() => is_changed(opt))

	const row = (
		<box class="row" tooltipText={note}>
			<label class="row-title" xalign={0} valign={CENTER} label={title} />

			<box hexpand />

			<box valign={CENTER}>
				<Setter opt={opt} choices={choices} />
				<button
					class="reset"
					valign={CENTER}
					onClicked={() => opt.reset()}
					sensitive={changed}
				>
					<image iconName={icons.ui.refresh} useFallback />
				</button>
			</box>
		</box>
	) as Gtk.Box
	option_by_row.set(row, opt)
	return row
}

function SchemeColors({
	name,
	title,
}: {
	name: "dark" | "light"
	title: string
}) {
	const colors = theme[name]
	return (
		<Group title={title} visible={scheme.as((value) => value === name)}>
			<Row opt={colors.primary.bg} title="Primary" />
			<Row opt={colors.bg} title="Background" />
			<Row opt={colors.fg} title="Foreground" />
			<Row opt={colors.primary.fg} title="On Primary" />
			<Row opt={colors.widget} title="Widget" />
			<Row opt={colors.border} title="Border" />
			<Row opt={colors.error.bg} title="Error" />
		</Group>
	)
}

function Appearance() {
	return (
		<Page>
			<Group title="Theme">
				<WallpaperChooser />
				<Row opt={scheme} title="Scheme" />
				<Row opt={autotheme} title="Generate from Wallpaper" />
				<Row
					opt={tmux.accent}
					title="Sync Accent to tmux"
					note="Sets tmux's accent and selection highlight to the primary color"
				/>
			</Group>

			<Group title="Interface">
				<Row
					opt={options.scale}
					title="Scale"
					note="Scales the whole shell — helps on small or low-res displays"
				/>
				<Row opt={font} title="Font" />
				<Row opt={roundness} title="Roundness" />
				<Row opt={spacing} title="Spacing" />
				<Row opt={padding} title="Padding" />
				<Row opt={transition.duration} title="Animation Duration" />
			</Group>

			<Group title="Effects">
				<Row opt={blur} title="Enable Blur" />
				<Row opt={shadows} title="Show Shadows" />
				<Row opt={neumorphic} title="Use Neumorphic Style" />
				<Row
					opt={transparency}
					title="Transparency"
					note="0 is a solid background"
				/>
				<Row opt={widget.opacity} title="Widget Transparency" />
				<Row opt={border.width} title="Border Width" />
				<Row opt={border.opacity} title="Border Transparency" />
				<Row opt={hyprland.inactiveBorder} title="Inactive Border" />
			</Group>

			<SchemeColors name="dark" title="Dark Colors" />
			<SchemeColors name="light" title="Light Colors" />
		</Page>
	) as Gtk.Widget
}

function Shell() {
	return (
		<Page>
			<Group title="Bar">
				<Row opt={bar.position} title="Position" />
				<Row
					opt={bar.transparent}
					title="Use Transparency"
					note="Works best on minimalist wallpapers"
				/>
				<Row opt={bar.date.format} title="Date Format" />
				<Row opt={bar.corners} title="Corners" />
				<Row opt={bar.media.preferred} title="Preferred Player" />
			</Group>

			<Group title="Taskbar">
				<Row opt={taskbar.location} title="Location" />
				<Row opt={bar.taskbar.exclusive} title="Only Current Workspace" />
			</Group>

			<Group title="Dock">
				<Row opt={dock.mode} title="Mode" />
				<Row opt={dock.position} title="Position" />
				<Row opt={dock.scale} title="Scale" />
				<Row opt={dock.trash} title="Show Trash" />
			</Group>

			<Group title="Launcher">
				<Row opt={launcher.position} title="Position" />
				<Row opt={launcher.scale} title="Scale" />
				<Row opt={favorites.location} title="Favorites" />
				<Row opt={launcher.apps.max} title="Max Items" />
				<Row opt={bar.launcher.icon} title="Icon" />
			</Group>

			<Group title="Workspaces">
				<Row
					opt={bar.workspaces.count}
					title="Count"
					note="Set to 0 to make it dynamic"
				/>
			</Group>

			<Group title="Overview">
				<Row
					opt={overview.workspaces}
					title="Workspaces"
					note="Set to 0 to make it dynamic"
				/>
				<Row opt={overview.scale} title="Scale" />
			</Group>
		</Page>
	) as Gtk.Widget
}

function System() {
	const refresh_rates = createBinding(asusctl, "refresh_rates")
	return (
		<Page>
			<Group title="Notifications">
				<Row opt={notifications.position} title="Position" />
			</Group>

			<Group title="Desktop">
				<Row opt={desktop.enabled} title="Show Icons" />
				<Row opt={desktop.iconSize} title="Icon Size" />
			</Group>

			<Group title="Power Menu">
				<Row opt={powermenu.layout} title="Layout" />
				<Row opt={powermenu.labels} title="Show Labels" />
			</Group>

			<Group title="OSD">
				<Row opt={osd.position} title="Position" />
			</Group>

			<Group title="ASUS" visible={createBinding(asusctl, "available")}>
				<Row
					opt={asus.ac_hz}
					title="Refresh Rate (AC)"
					choices={refresh_rates}
				/>
				<Row
					opt={asus.bat_hz}
					title="Refresh Rate (Battery)"
					choices={refresh_rates}
				/>
			</Group>
		</Page>
	) as Gtk.Widget
}

export function create_pages(): settings_page[] {
	return [
		{ name: "Appearance", icon_name: icons.ui.themes, widget: Appearance() },
		{ name: "Shell", icon_name: icons.ui.toolbars, widget: Shell() },
		{ name: "System", icon_name: icons.ui.settings, widget: System() },
	]
}
