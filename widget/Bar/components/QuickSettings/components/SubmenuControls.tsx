import { type Accessor, createState, type FCProps, type Node } from "ags"
import { Gtk } from "ags/gtk4"

import GLib from "gi://GLib"
import Pango from "gi://Pango"

import { launch_program } from "$lib/app_launch"
import icons from "$lib/icons"
import { err, log_error } from "$lib/result"
import type { maybe_accessor } from "$lib/gtk"
import { on_window_toggle } from "$lib/windowing"

import options from "$shell/options"

const { SLIDE_DOWN } = Gtk.RevealerTransitionType
const { VERTICAL } = Gtk.Orientation
const { EllipsizeMode } = Pango

type menu_props = FCProps<
	Gtk.Widget,
	{
		name: string
		icon_name?: maybe_accessor<string>
		title?: maybe_accessor<string>
		header_child?: Node
		children?: Node | Node[]
	}
>

type toggle_button_props = FCProps<
	Gtk.Widget,
	{
		name?: string
		icon_name?: maybe_accessor<string>
		label?: maybe_accessor<string>
		active?: Accessor<boolean>
		on_toggle?: () => void
		on_arrow?: () => void
	}
>

type arrow_props = FCProps<
	Gtk.Button,
	{
		name: string
		on_arrow?: () => void
		visible?: maybe_accessor<boolean>
		tooltip_text?: maybe_accessor<string>
	}
>

const [opened_menu_name, set_opened_menu_name] = createState("")

export const quick_settings_submenu = {
	opened: opened_menu_name,
	close() {
		set_opened_menu_name("")
	},
	toggle(name: string) {
		set_opened_menu_name(opened_menu_name.peek() === name ? "" : name)
	},
}

export function Menu({
	name,
	icon_name,
	title,
	header_child,
	children,
}: menu_props) {
	return (
		<revealer
			transitionType={SLIDE_DOWN}
			transitionDuration={options.transition.duration}
			revealChild={quick_settings_submenu.opened.as(
				(opened) => opened === name,
			)}
			vexpand={false}
			hexpand={false}
		>
			<box class={`menu ${name}`} orientation={VERTICAL}>
				<box class="title-box horizontal">
					<image
						class="icon"
						iconName={icon_name}
						valign={Gtk.Align.CENTER}
						useFallback
					/>
					<label
						class="title"
						label={title}
						valign={Gtk.Align.CENTER}
						yalign={0.5}
					/>
					{header_child}
				</box>
				<Gtk.Separator />
				<box
					class="content vertical"
					orientation={VERTICAL}
					vexpand
					hexpand
					children={children}
				/>
			</box>
		</revealer>
	)
}

export function ToggleButton({
	name,
	icon_name,
	label,
	active,
	on_toggle,
	on_arrow,
}: toggle_button_props) {
	const base = name !== undefined ? "toggle-button" : "simple-toggle"
	const class_name =
		active?.as((enabled) => (enabled ? `${base} active` : base)) ?? base
	return (
		<box class={class_name}>
			<button
				onClicked={on_toggle}
				tooltipText={label}
				sensitive={on_toggle !== undefined}
			>
				<box class="horizontal" hexpand>
					<image class="icon" iconName={icon_name} useFallback />
					<label
						class="label"
						ellipsize={EllipsizeMode.END}
						maxWidthChars={11}
						label={label}
					/>
				</box>
			</button>
			{name !== undefined && <Arrow name={name} on_arrow={on_arrow} />}
		</box>
	)
}

export function Arrow({ name, visible, tooltip_text, on_arrow }: arrow_props) {
	const indicator = quick_settings_submenu.opened.as((opened) =>
		opened === name ? "indicator open" : "indicator",
	)
	return (
		<button
			class="arrow"
			visible={visible}
			tooltipText={tooltip_text ?? ""}
			onClicked={() => {
				quick_settings_submenu.toggle(name)
				on_arrow?.()
			}}
		>
			<image iconName={icons.ui.arrow.right} useFallback class={indicator} />
		</button>
	)
}

export function SettingsRow({ on_clicked }: { on_clicked: () => void }) {
	return (
		<button onClicked={on_clicked} hexpand>
			<box class="settings horizontal">
				<image iconName={icons.ui.settings} useFallback />
				<label label="Settings" />
			</box>
		</button>
	)
}

export async function open_gnome_settings(panel: string) {
	const path = GLib.find_program_in_path("gnome-control-center")
	const launched = path
		? await launch_program(["env", "XDG_CURRENT_DESKTOP=GNOME", path, panel])
		: err("Could not locate gnome-control-center")
	log_error(
		launched,
		`quicksettings.settings: Failed to open ${panel} settings`,
	)
}

on_window_toggle("quicksettings", (visible) => {
	if (!visible) quick_settings_submenu.close()
})
