import app from "$lib/app"

import {
	type Accessor,
	createBinding,
	createComputed,
	createEffect,
	createMemo,
	For,
	onCleanup,
} from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"
import GObject from "ags/gobject"

import AstalHyprland from "gi://AstalHyprland"

import { idle, timeout, type timer } from "$lib/time"
import { hyprland, hyprland_command } from "$lib/hyprland"
import { attempt, log_error_async } from "$lib/result"
import {
	close_client,
	create_client_title_accessor,
	create_workspace_clients,
	fallback_monitor_height,
	fallback_monitor_width,
	focus_client,
	focused_window_client,
	move_client_to_workspace,
	on_window_toggle,
	client_placement_version,
	refresh_client_placement,
} from "$lib/windowing"
import { client_icon_name } from "$lib/icons"

import options, { scale_factor, scaled } from "$shell/options"

import { PopupWindow } from "widget/shared/PopupWindow"

import { PanelButton } from "../PanelButton"

export namespace Overview {
	const overview_name = "overview"
	const { CENTER, FILL } = Gtk.Align
	const { MOVE } = Gdk.DragAction
	const { OVERLAY } = Astal.Layer
	const overview_sync_interval_ms = 250

	function create_client_sync() {
		let sync_timer: timer | null = null
		let generation = 0
		let in_flight = false
		let visible = false
		let previous_snapshot = ""
		let sync_warned = false

		function schedule_sync() {
			if (!visible || sync_timer) return

			const current_generation = generation
			sync_timer = timeout(overview_sync_interval_ms, () => {
				sync_timer = null
				if (!visible || current_generation !== generation) return

				sync_when_idle()
			})
		}

		function sync_when_idle() {
			if (in_flight) schedule_sync()
			else sync_now()
		}

		function stop() {
			visible = false
			generation++
			sync_timer?.cancel()
			sync_timer = null
		}

		function warn_sync_failure(error: unknown) {
			if (!sync_warned)
				console.warn("overview: Hyprland client sync failed", error)
			sync_warned = true
		}

		function refresh_if_moved() {
			const snapshot = client_snapshot()
			if (snapshot === previous_snapshot) return

			previous_snapshot = snapshot
			refresh_client_placement()
		}

		function sync_now() {
			if (in_flight) return

			in_flight = true
			const current_generation = generation
			hyprland.sync_clients((_source, response) => {
				const synced = attempt(() => hyprland.sync_clients_finish(response))
				if (!synced.ok) warn_sync_failure(synced.err)
				in_flight = false

				if (synced.ok && current_generation === generation) {
					sync_warned = false
					refresh_if_moved()
				}

				schedule_sync()
			})
		}

		function start() {
			stop()
			visible = true
			sync_when_idle()
		}

		return { start, stop }
	}

	export function Button() {
		const workspaces = createComputed(() =>
			workspace_ids(options.bar.workspaces.count()),
		)

		function class_name(workspace_id: number) {
			const occupants = create_workspace_clients(workspace_id)
			const focused = createBinding(hyprland, "focusedWorkspace")
			return createComputed(() => {
				const classes: string[] = []
				if (focused()?.id === workspace_id) classes.push("active")
				if (occupants().length > 0) classes.push("occupied")
				return classes.join(" ")
			})
		}
		return (
			<PanelButton target_window={overview_name} class="workspaces">
				<box valign={CENTER}>
					<For each={workspaces}>
						{(workspace_id) => (
							<label
								valign={CENTER}
								name={`${workspace_id}`}
								label={`${workspace_id}`}
								class={class_name(workspace_id)}
							/>
						)}
					</For>
				</box>
			</PanelButton>
		)
	}

	export function Window() {
		const existing = app.get_window(overview_name)
		if (existing) return existing

		const workspaces = createComputed(() =>
			workspace_ids(options.overview.workspaces()),
		)

		const sync = create_client_sync()
		onCleanup(
			on_window_toggle(overview_name, (visible) => {
				if (visible) sync.start()
				else sync.stop()
			}),
		)
		onCleanup(sync.stop)
		return (
			<PopupWindow name={overview_name} application={app} layer={OVERLAY}>
				<box class="overview horizontal">
					<For each={workspaces}>
						{(workspace_id) => <Workspace id={workspace_id} />}
					</For>
				</box>
			</PopupWindow>
		)
	}

	function client_key(client: AstalHyprland.Client) {
		return [
			client.address,
			client.workspace?.id,
			client.x,
			client.y,
			client.width,
			client.height,
		].join(":")
	}

	function client_snapshot() {
		return hyprland.clients.map(client_key).sort().join("|")
	}

	function is_client_address(value: unknown): value is string {
		return typeof value === "string" && /^(?:0x)?[0-9a-fA-F]+$/.test(value)
	}

	function sanitize_dimension(
		value: number | null | undefined,
		fallback: number,
	) {
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
			return fallback
		return value
	}

	function overview_factor() {
		return (scale_factor(options.overview.scale) * 9) / 100
	}

	function workspace_ids(total: number) {
		if (total > 0)
			return Array.from(
				{ length: Math.min(16, total) },
				(_value, index) => index + 1,
			)

		const workspaces = createBinding(hyprland, "workspaces")() ?? []
		const ids = workspaces
			.map((workspace) => workspace.id)
			.filter((id) => id > 0)
		return [...new Set(ids)].sort((a, b) => a - b)
	}

	function workspace_monitor(workspace_id: number) {
		return (
			hyprland.get_workspace(workspace_id)?.get_monitor() ??
			hyprland.get_focused_monitor() ??
			hyprland.monitors[0] ??
			null
		)
	}

	function monitor_size(monitor: AstalHyprland.Monitor | null) {
		if (!monitor)
			return { width: fallback_monitor_width, height: fallback_monitor_height }

		const transform = createBinding(monitor, "transform")()
		const rotated = [1, 3, 5, 7].includes(transform)
		const monitor_scale = sanitize_dimension(
			createBinding(monitor, "scale")(),
			1,
		)
		const width = sanitize_dimension(
			createBinding(monitor, "width")(),
			fallback_monitor_width,
		)
		const height = sanitize_dimension(
			createBinding(monitor, "height")(),
			fallback_monitor_height,
		)
		return {
			width: (rotated ? height : width) / monitor_scale,
			height: (rotated ? width : height) / monitor_scale,
		}
	}

	function place_client_widget(self: Gtk.Widget, client: AstalHyprland.Client) {
		const parent = self.get_parent()
		if (!(parent instanceof Gtk.Fixed)) return

		const monitor = workspace_monitor(client.get_workspace()?.id ?? 0)
		const factor = overview_factor()
		const x = Math.round(factor * (client.get_x() - (monitor?.get_x() ?? 0)))
		const y = Math.round(factor * (client.get_y() - (monitor?.get_y() ?? 0)))
		parent.move(self, x, y)
	}

	function overview_size(size: Accessor<number>) {
		return createComputed(() => {
			client_placement_version()
			return Math.round(overview_factor() * size())
		})
	}

	function watch_client_placement(
		client: AstalHyprland.Client,
		schedule_update: () => void,
	) {
		let disposed = false
		onCleanup(() => {
			disposed = true
		})
		createEffect(() => {
			if (disposed) return

			createBinding(hyprland, "monitors")()
			for (const property of ["x", "y", "width", "height", "monitor"] as const)
				createBinding(client, property)()
			const workspace = createBinding(client, "workspace")()
			const monitor = workspace ? createBinding(workspace, "monitor")() : null

			if (monitor) {
				createBinding(monitor, "x")()
				createBinding(monitor, "y")()
				monitor_size(monitor)
			}

			options.overview.scale()
			client_placement_version()
			schedule_update()
		})
	}

	function Client({ client }: { client: AstalHyprland.Client }) {
		const class_name = focused_window_client.as((current_client) =>
			current_client?.address === client.address ? "client active" : "client",
		)

		const title = create_client_title_accessor(client)
		const content_provider = Gdk.ContentProvider.new_for_value(
			client.get_address(),
		)

		const scaled_width = overview_size(createBinding(client, "width"))
		const scaled_height = overview_size(createBinding(client, "height"))
		let widget: Gtk.Widget | null = null
		let update_timer: timer | null = null

		function schedule_update() {
			if (update_timer) return

			update_timer = idle(() => {
				update_timer = null
				if (widget) place_client_widget(widget, client)
			})
		}

		watch_client_placement(client, schedule_update)

		let image_widget: Gtk.Image | null = null
		onCleanup(() => {
			update_timer?.cancel()
			widget = null
			image_widget = null
		})
		return (
			<button
				class={class_name}
				tooltipText={title}
				heightRequest={scaled_height}
				widthRequest={scaled_width}
				onClicked={() => void focus_client(client)}
				$={(self) => {
					widget = self
				}}
			>
				<image
					vexpand
					hexpand
					valign={CENTER}
					halign={CENTER}
					iconName={createBinding(client, "class").as((name) =>
						client_icon_name(null, name),
					)}
					pixelSize={scaled(16)}
					$={(self) => {
						image_widget = self
					}}
				/>
				<Gtk.GestureClick
					button={Gdk.BUTTON_MIDDLE}
					onPressed={(self) => {
						void close_client(client)
						self.reset()
					}}
				/>
				<Gtk.DragSource
					actions={MOVE}
					content={content_provider}
					onDragBegin={(source) => {
						if (!image_widget) return

						source.set_icon(Gtk.WidgetPaintable.new(image_widget), 8, 8)
					}}
				/>
			</button>
		)
	}

	function Workspace({ id: workspace_id }: { id: number }) {
		const class_name = createBinding(hyprland, "focusedWorkspace").as(
			(focused_workspace) =>
				focused_workspace?.id === workspace_id
					? "workspace active"
					: "workspace",
		)

		const css = createMemo(() => {
			const factor = overview_factor()
			createBinding(hyprland, "workspaces")()
			const workspace = hyprland.get_workspace(workspace_id)
			const assigned = workspace ? createBinding(workspace, "monitor")() : null
			const monitor =
				assigned ??
				createBinding(hyprland, "focusedMonitor")() ??
				createBinding(hyprland, "monitors")()[0] ??
				null

			const { width, height } = monitor_size(monitor)
			return `min-width: ${factor * width}px; min-height: ${factor * height}px;`
		})

		const clients = create_workspace_clients(workspace_id)
		return (
			<button
				name={`${workspace_id}`}
				class={class_name}
				tooltipText={`${workspace_id}`}
				css={css}
				valign={CENTER}
				onClicked={() =>
					log_error_async(
						hyprland_command(
							`dispatch hl.dsp.focus({ workspace = ${workspace_id} })`,
						),
						"overview.workspace: Failed to switch workspace",
					)
				}
			>
				<Gtk.DropTarget
					actions={MOVE}
					formats={Gdk.ContentFormats.new_for_gtype(GObject.TYPE_STRING)}

					onDrop={(_target, value) => {
						if (!is_client_address(value)) return false
						if (!hyprland.get_client(value)) return false

						move_client_to_workspace(value, workspace_id)
						return true
					}}
				/>
				<Gtk.Fixed hexpand vexpand halign={FILL} valign={FILL}>
					<For each={clients} id={(client) => client.address}>
						{(client) => <Client client={client} />}
					</For>
				</Gtk.Fixed>
			</button>
		)
	}
}
