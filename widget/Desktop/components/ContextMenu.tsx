import { createComputed, createState, onCleanup } from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"

import Graphene from "gi://Graphene"

import { idle, timeout } from "$lib/time"
import { attempt, attempt_async, log_error, log_error_async } from "$lib/result"
import type { maybe_accessor } from "$lib/gtk"
import { schedule_monitor_window_release } from "$lib/windowing"

import options from "$shell/options"

import {
	copy_desktop_files,
	create_desktop_entry,
	cut_desktop_files,
	default_monitor,
	desktop_file_by_path,
	desktop_interaction,
	open_desktop_files,
	paste_desktop_files,
	remove_desktop_files,
} from "../desktop_model"
import { directory_type } from "../file_operations"
import { DesktopLauncherCreator } from "./LauncherCreator"
import { DesktopOpenWith } from "./OpenWith"

const { TOP, LEFT } = Astal.WindowAnchor
const { KEY_Escape, KEY_Shift_L, KEY_Shift_R } = Gdk
const { START, CENTER, END, FILL } = Gtk.Align
const { HORIZONTAL, VERTICAL } = Gtk.Orientation
const hide_delay_ms = 100

const [target, set_target] = createState<{
	monitor: Gdk.Monitor
	monitor_id: string
} | null>(null)
const [position, set_position] = createState({ x: 0, y: 0 })
const [shift_held, set_shift_held] = createState(false)
let desktop_pointer_inside = false
let menu_pointer_inside = false
const context_windows = new Map<Gdk.Monitor, Gtk.Window>()

function menu_monitor_id(): string {
	return target.peek()?.monitor_id ?? default_monitor
}

export const desktop_context_menu = {
	target,
	position,
	shift_held,
	track_shift(key: number, held: boolean) {
		if (key !== KEY_Shift_L && key !== KEY_Shift_R) return false

		set_shift_held(held)
		return true
	},
	show({
		monitor,
		monitor_id,
		x,
		y,
		shift = false,
	}: {
		monitor: Gdk.Monitor
		monitor_id: string
		x: number
		y: number
		shift?: boolean
	}) {
		if (!options.desktop.enabled.peek()) return

		desktop_interaction.invalidate_pending_rename()
		set_position({ x, y })
		set_shift_held(shift)
		menu_pointer_inside = true
		set_target({ monitor, monitor_id })
	},
	hide() {
		set_target(null)
		set_shift_held(false)
		menu_pointer_inside = false
	},
	enter_desktop() {
		desktop_pointer_inside = true
	},
	leave_desktop() {
		desktop_pointer_inside = false
		desktop_context_menu.hide_if_outside()
	},
	enter_menu() {
		menu_pointer_inside = true
	},
	leave_menu() {
		menu_pointer_inside = false
		desktop_context_menu.hide_if_outside()
	},
	hide_if_outside() {
		timeout(hide_delay_ms, () => {
			if (target.peek() && !desktop_pointer_inside && !menu_pointer_inside)
				desktop_context_menu.hide()
		})
	},
}

type action = () => void | Promise<void>

function run_action(run: action) {
	const outcome = attempt(run)
	desktop_context_menu.hide()
	if (!log_error(outcome, "desktop.menu: Action failed")) return

	const pending = outcome.value
	if (!(pending instanceof Promise)) return

	log_error_async(
		attempt_async(() => pending),
		"desktop.menu: Action failed",
	)
}

function selected_paths() {
	return desktop_interaction.selected.peek()
}

function with_single_selection(run: (path: string) => void | Promise<void>) {
	const path = selected_paths()[0]
	if (path) return run(path)
}

async function create_then_rename(monitor_id: string, kind: "folder" | "file") {
	const generation = desktop_interaction.generation
	const monitor = target.peek()?.monitor
	const window = monitor && context_windows.get(monitor)
	const path = await create_desktop_entry(monitor_id, { kind })
	if (!path || generation !== desktop_interaction.generation) return

	idle(() => {
		if (monitor && (!window || context_windows.get(monitor) !== window)) return
		if (generation === desktop_interaction.generation)
			desktop_interaction.rename.begin(path)
	})
}

function is_inside(
	content: Gtk.Widget | null,
	widget: Gtk.Widget | null,
	x: number,
	y: number,
) {
	if (!content || !widget) return false

	const [computed, bounds] = content.compute_bounds(widget)
	if (!computed) return false
	return bounds.contains_point(new Graphene.Point({ x, y }))
}

function Action({
	label,
	shortcut = "",
	visible = true,
	run,
}: {
	label: maybe_accessor<string>
	shortcut?: maybe_accessor<string>
	visible?: maybe_accessor<boolean>
	run: action
}) {
	return (
		<button
			halign={FILL}
			hexpand
			visible={visible}
			onClicked={() => run_action(run)}
		>
			<box orientation={HORIZONTAL} hexpand>
				<label label={label} halign={START} hexpand xalign={0} />
				<label
					class="shortcut"
					label={shortcut}
					visible={!!shortcut}
					halign={END}
					valign={CENTER}
				/>
			</box>
		</button>
	)
}

function MenuContent({ $: ref }: { $?: (widget: Gtk.Widget) => void }) {
	const has_selection = desktop_interaction.selected.as(
		(paths) => paths.length > 0,
	)
	const single_selection = desktop_interaction.selected.as(
		(paths) => paths.length === 1,
	)
	const background_menu = desktop_interaction.selected.as(
		(paths) => paths.length === 0,
	)

	const open_with_visible = createComputed(() => {
		const paths = desktop_interaction.selected()
		if (paths.length !== 1) return false

		const selected = desktop_file_by_path(paths[0])
		return !!selected && selected.content_type !== directory_type
	})
	return (
		<box class="contents" orientation={VERTICAL} hexpand $={ref}>
			<Action
				label="Open"
				shortcut="↩"
				visible={single_selection}
				run={() => open_desktop_files(selected_paths())}
			/>
			<Action
				label="Open With…"
				visible={open_with_visible}
				run={() => with_single_selection(DesktopOpenWith.open)}
			/>
			<Action
				label="Rename"
				shortcut="F2"
				visible={single_selection}
				run={() => with_single_selection(desktop_interaction.rename.begin)}
			/>
			<Action
				label="Cut"
				shortcut="Ctrl+X"
				visible={has_selection}
				run={() => cut_desktop_files(selected_paths())}
			/>
			<Action
				label="Copy"
				shortcut="Ctrl+C"
				visible={has_selection}
				run={() => copy_desktop_files(selected_paths())}
			/>
			<Action
				label="Paste"
				shortcut="Ctrl+V"
				run={() => paste_desktop_files(menu_monitor_id())}
			/>
			<Action
				label={shift_held.as((shift) =>
					shift ? "Delete Immediately" : "Move to Trash",
				)}
				shortcut={shift_held.as((shift) => (shift ? "⇧⌫" : "⌫"))}
				visible={has_selection}
				run={() =>
					remove_desktop_files(selected_paths(), {
						permanently: shift_held.peek(),
					})
				}
			/>
			<Gtk.Separator visible={background_menu} />
			<Action
				label="New Launcher"
				visible={background_menu}
				run={() => DesktopLauncherCreator.open(menu_monitor_id())}
			/>
			<Action
				label="New Folder"
				visible={background_menu}
				run={() => create_then_rename(menu_monitor_id(), "folder")}
			/>
			<Action
				label="New Text File"
				visible={background_menu}
				run={() => create_then_rename(menu_monitor_id(), "file")}
			/>
		</box>
	)
}

export function DesktopContextMenu({
	gdkmonitor,
}: {
	gdkmonitor: Gdk.Monitor
}) {
	const shown = createComputed(
		() => options.desktop.enabled() && target()?.monitor === gdkmonitor,
	)

	let content: Gtk.Widget | null = null
	let window: Gtk.Window | null = null
	const margins = menu_margins(gdkmonitor, shown, () => content)

	onCleanup(() => {
		if (window && context_windows.get(gdkmonitor) === window) {
			if (target.peek()?.monitor === gdkmonitor) desktop_context_menu.hide()
			context_windows.delete(gdkmonitor)
		}
		schedule_monitor_window_release(window)
	})

	return (
		<window
			name="desktop-context-menu"
			layer={Astal.Layer.TOP}
			exclusivity={Astal.Exclusivity.IGNORE}
			anchor={TOP | LEFT}
			gdkmonitor={gdkmonitor}
			visible={shown}
			onHide={() => {
				if (
					!options.desktop.enabled.peek() &&
					target.peek()?.monitor === gdkmonitor
				)
					desktop_context_menu.hide()
			}}
			keymode={Astal.Keymode.ON_DEMAND}
			marginLeft={margins.as((point) => point.x)}
			marginTop={margins.as((point) => point.y)}
			css="background: transparent;"
			$={(self) => {
				window = self
				context_windows.set(gdkmonitor, self)
			}}
		>
			<Gtk.EventControllerKey
				onKeyPressed={(_unused, key) => {
					if (desktop_context_menu.track_shift(key, true)) return false
					if (key !== KEY_Escape) return false

					desktop_context_menu.hide()
					return true
				}}
				onKeyReleased={(_unused, key) => {
					desktop_context_menu.track_shift(key, false)
					return false
				}}
			/>
			<Gtk.EventControllerMotion
				onEnter={desktop_context_menu.enter_menu}
				onLeave={desktop_context_menu.leave_menu}
			/>
			<Gtk.GestureClick
				onPressed={(controller, _count, x, y) => {
					if (!is_inside(content, controller.get_widget(), x, y))
						desktop_context_menu.hide()
				}}
			/>
			<MenuContent
				$={(widget) => {
					content = widget
				}}
			/>
		</window>
	)
}

function menu_margins(
	gdkmonitor: Gdk.Monitor,
	shown: () => boolean,
	content: () => Gtk.Widget | null,
) {
	return createComputed(() => {
		const point = position()
		shift_held()
		if (!shown()) return point
		const widget = content()
		if (!widget) return point

		const extent = gdkmonitor.get_geometry()
		const [, width] = widget.measure(HORIZONTAL, -1)
		const [, height] = widget.measure(VERTICAL, width)
		return {
			x: Math.max(0, Math.min(point.x, extent.width - width)),
			y: Math.max(0, Math.min(point.y, extent.height - height)),
		}
	})
}
