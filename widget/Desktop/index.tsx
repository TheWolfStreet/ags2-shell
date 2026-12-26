import app from "$lib/app"

import { createBinding, createComputed, createState, onCleanup } from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"

import AstalHyprland from "gi://AstalHyprland"

import { idle } from "$lib/time"
import { focus_client, schedule_monitor_window_release } from "$lib/windowing"
import { input_surface_css, parse_font } from "$lib/gtk"
import { hyprland } from "$lib/hyprland"

import options, { scale_factor } from "$shell/options"

import { dock_window_thickness } from "widget/Dock"

import { attach_desktop_keyboard, DesktopGrid } from "./components/Grid"
import { DesktopContextMenu } from "./components/ContextMenu"
import {
	desktop_interaction,
	desktop_grid_of,
	resize_desktop_grid,
	set_desktop_monitors,
} from "./desktop_model"
import { desktop_cell_of, grid_metrics_of } from "./grid_geometry"

const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor

const configured = new Map<Gdk.Monitor, string>()

export namespace Desktop {
	export const ContextMenuWindow = DesktopContextMenu

	export function Window({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
		let window: Gtk.Window | null = null
		const hypr_monitors = createBinding(hyprland, "monitors")
		const geometry = createBinding(gdkmonitor, "geometry")
		const connector = createBinding(gdkmonitor, "connector")
		const [monitor_id, set_monitor_id] = createState("")
		const grid = createComputed(() => desktop_grid_of(monitor_id()))

		const snapshot = createComputed(() => {
			const bounds = geometry()
			const { width, height } = bounds
			if (width <= 0 || height <= 0) return null

			const name = connector() || hyprland_name_at(hypr_monitors(), bounds)
			return name ? desktop_grid_snapshot(bounds, name) : null
		})

		function report_grid() {
			const current = snapshot.peek()
			if (current) resize_desktop_grid(current.monitor_id, current.metrics)
			const next_monitor_id = current?.monitor_id ?? ""

			if (monitor_id.peek() === next_monitor_id) return

			if (next_monitor_id) configured.set(gdkmonitor, next_monitor_id)
			else configured.delete(gdkmonitor)
			report_monitors()
			set_monitor_id(next_monitor_id)
		}

		const monitor_handler = app.connect("notify::monitors", report_monitors)
		const unsubscribe = snapshot.subscribe(report_grid)
		report_grid()

		const client_added_handler = hyprland.connect(
			"client-added",
			(_self, client) => {
				idle(() => {
					if (window?.is_active && cursor_over(client))
						void focus_client(client)
				})
			},
		)

		onCleanup(() => {
			unsubscribe()
			app.disconnect(monitor_handler)
			configured.delete(gdkmonitor)
			report_monitors()
			hyprland.disconnect(client_added_handler)
			schedule_monitor_window_release(window)
			window = null
		})

		return (
			<window
				name="desktop"
				namespace="desktop"
				layer={Astal.Layer.BOTTOM}
				exclusivity={Astal.Exclusivity.IGNORE}
				anchor={TOP | BOTTOM | LEFT | RIGHT}
				gdkmonitor={gdkmonitor}
				visible={options.desktop.enabled}
				keymode={Astal.Keymode.ON_DEMAND}
				css={input_surface_css}
				$={(self) => {
					window = self
					attach_desktop_keyboard(self, grid)
					desktop_interaction.register_root(self)
				}}
			>
				<DesktopGrid monitor={gdkmonitor} grid={grid} />
			</window>
		)
	}

	function desktop_grid_snapshot(
		{ width, height }: Gdk.Rectangle,
		name: string,
	) {
		const scale = scale_factor()
		const cell = desktop_cell_of(
			options.desktop.iconSize(),
			scale,
			parse_font(options.font()).size,
		)
		return {
			monitor_id: `monitor:${name.toLowerCase()}`,
			metrics: grid_metrics_of(width, height, desktop_padding(), cell, scale),
		}
	}
}

function hyprland_name_at(
	monitors: AstalHyprland.Monitor[] | null,
	bounds: Gdk.Rectangle,
): string | undefined {
	return monitors?.find(
		(item) =>
			item.x === bounds.x &&
			item.y === bounds.y &&
			item.width === bounds.width &&
			item.height === bounds.height,
	)?.name
}

function report_monitors() {
	const monitor_ids: string[] = []
	for (const monitor of app.get_monitors()) {
		const monitor_id = configured.get(monitor)
		if (monitor_id) monitor_ids.push(monitor_id)
	}

	set_desktop_monitors(monitor_ids)
}

function desktop_padding() {
	const factor = scale_factor()
	const padding = Math.max(0, Math.floor(options.theme.padding() * factor))
	const font = Math.max(8, Math.round(parse_font(options.font()).size * factor))
	const bar = Math.max(24, Math.round(font + padding * 1.6 + 10 * factor))
	let top = 0
	let bottom = 0
	let left = 0

	if (options.bar.position() === "bottom-center") bottom += bar
	else top += bar

	if (
		options.taskbar.location() === "dock" &&
		options.dock.mode() === "static"
	) {
		const dock =
			dock_window_thickness(scale_factor(options.dock.scale)) +
			Math.max(0, Math.floor(options.theme.spacing() * factor))
		if (options.dock.position() === "center-left") left += dock
		else if (options.dock.position() === "bottom-center") bottom += dock
	}
	return { top, right: 0, bottom, left }
}

function cursor_over(client: AstalHyprland.Client): boolean {
	const cursor = hyprland.cursorPosition
	return (
		cursor.x >= client.x &&
		cursor.x < client.x + client.width &&
		cursor.y >= client.y &&
		cursor.y < client.y + client.height
	)
}
