import app from "$lib/app"

import {
	type Accessor,
	createBinding,
	createComputed,
	createMemo,
	createRoot,
	createState,
	onCleanup,
} from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import AstalHyprland from "gi://AstalHyprland"
import giCairo from "cairo"

import { idle } from "$lib/time"
import { hyprland, hyprland_command } from "$lib/hyprland"
import { lua_string } from "$lib/lua"
import { err, log_error, ok, type result } from "$lib/result"

export const fallback_monitor_width = 1920
export const fallback_monitor_height = 1080

export function ignore_input(widget: Gtk.Window) {
	widget.get_surface()?.set_input_region(new giCairo.Region())
}

export function on_window_toggle(
	name: string,
	callback: (visible: boolean) => void,
) {
	const handler = app.connect("window-toggled", (_app, window: Gtk.Window) => {
		if (window.name === name) callback(window.visible)
	})
	return () => app.disconnect(handler)
}

const built_windows = new Set<string>()

export function ensure_window(
	name: string,
	build: () => JSX.Element,
): Gtk.Window | null {
	const existing = app.get_window(name)
	if (existing) return existing
	if (built_windows.has(name)) return null

	const window = createRoot(() => build() as Gtk.Window)
	built_windows.add(name)
	return window
}

export function schedule_monitor_window_release(window?: Gtk.Window | null) {
	if (!window) return

	window.set_visible(false)
	idle(() => window.destroy())
}

function find_hyprland_monitor(target: Gdk.Monitor) {
	const connector = target.get_connector()
	const geometry = target.get_geometry()
	return (
		hyprland.monitors.find((monitor) => monitor.name === connector) ??
		hyprland.monitors.find(
			(monitor) => monitor.x === geometry.x && monitor.y === geometry.y,
		)
	)
}

function visible_workspace_id(monitor: AstalHyprland.Monitor) {
	const special = monitor.specialWorkspace?.id
	if (special) return special
	return monitor.activeWorkspace?.id
}

function is_fullscreen(client: AstalHyprland.Client) {
	const { FULLSCREEN } = AstalHyprland.Fullscreen
	return (
		client.fullscreen === FULLSCREEN || client.fullscreenClient === FULLSCREEN
	)
}

function has_fullscreen_client(monitor: AstalHyprland.Monitor) {
	const workspace = visible_workspace_id(monitor)
	if (typeof workspace !== "number") return false
	return hyprland.clients.some(
		(client) =>
			client.mapped &&
			!client.hidden &&
			client.monitor?.id === monitor.id &&
			client.workspace?.id === workspace &&
			is_fullscreen(client),
	)
}

export function create_monitor_fullscreen(target: Gdk.Monitor) {
	const [fullscreen, set_fullscreen] = createState(false)
	const sync = () => {
		const monitor = find_hyprland_monitor(target)
		set_fullscreen(monitor ? has_fullscreen_client(monitor) : false)
	}

	const event_handler = hyprland.connect("event", sync)
	sync()
	onCleanup(() => hyprland.disconnect(event_handler))
	return fullscreen
}

const overlay_classes = new Set(["org.kde.kdeconnect.daemon"])

function same_clients(
	previous: AstalHyprland.Client[],
	next: AstalHyprland.Client[],
) {
	return (
		previous.length === next.length &&
		previous.every((client, index) => client === next[index])
	)
}

const clients = createBinding(hyprland, "clients")

const eligible_clients = createMemo(
	() =>
		(clients() ?? []).filter((client) => {
			if (!client) return false

			const name = createBinding(client, "class")()
			if (overlay_classes.has(name)) return false
			if (
				name &&
				!(
					createBinding(client, "xwayland")() &&
					createBinding(client, "floating")()
				)
			)
				return true
			return Boolean(createBinding(client, "title")()?.length)
		}),
	{ equals: same_clients },
)

export const focused_window_client = createBinding(hyprland, "focusedClient")

export function create_client_title_accessor(client: AstalHyprland.Client) {
	const title = createBinding(client, "title")
	const class_name = createBinding(client, "class")
	return createComputed(() => {
		if (title()?.length) return title()

		const name = (class_name() || "Unknown").split(".").pop()!
		return name.charAt(0).toUpperCase() + name.slice(1).toLowerCase()
	})
}

export function get_client_workspace_id(client: AstalHyprland.Client) {
	return client.workspace?.id ?? null
}

const [client_placement_version, set_client_placement_version] = createState(0)
let placement_handlers: number[] = []

function bump_client_placement() {
	set_client_placement_version(client_placement_version.peek() + 1)
}

function install_placement_tracker() {
	if (placement_handlers.length > 0) return

	placement_handlers = [
		hyprland.connect("client-moved", bump_client_placement),
		hyprland.connect("client-added", bump_client_placement),
		hyprland.connect("client-removed", bump_client_placement),
		hyprland.connect("event", (_source, name) => {
			if (name === "resync") bump_client_placement()
		}),
	]
}

app.connect("shutdown", () => {
	for (const handler of placement_handlers) hyprland.disconnect(handler)
	placement_handlers = []
})

export function refresh_client_placement() {
	install_placement_tracker()
	bump_client_placement()
}

export { client_placement_version }

export function create_workspace_clients(workspace_id: number) {
	install_placement_tracker()
	return createMemo(
		() => {
			client_placement_version()
			return eligible_clients().filter(
				(client) => get_client_workspace_id(client) === workspace_id,
			)
		},
		{ equals: same_clients },
	)
}

function sort_by_workspace(clients: AstalHyprland.Client[]) {
	return [...clients].sort(
		(a, b) =>
			(get_client_workspace_id(a) ?? 0) - (get_client_workspace_id(b) ?? 0),
	)
}

type client_reference = AstalHyprland.Client | string | null | undefined

function client_address(client: client_reference): string {
	if (typeof client === "string") return client.trim()
	return (client?.address ?? "").trim()
}

function client_window(client: client_reference): result<string> {
	const address = client_address(client)
	if (!address) return err("Client has no address")

	const hex = address.startsWith("0x") ? address : `0x${address}`
	return ok(lua_string(`address:${hex}`))
}

async function dispatch_to_client(
	client: client_reference,
	dispatcher: (window: string) => string,
	tag: string,
): Promise<result<void>> {
	const window = client_window(client)
	const result = window.ok
		? await hyprland_command(`dispatch ${dispatcher(window.value)}`)
		: window
	log_error(result, tag)
	return result
}

export function focus_client(client: client_reference) {
	return dispatch_to_client(
		client,
		(window) => `hl.dsp.focus({ window = ${window} })`,
		"windowing.focus: Failed to focus client",
	)
}

export function raise_client(client: client_reference) {
	return dispatch_to_client(
		client,
		(window) =>
			`hl.dsp.window.alter_zorder({ mode = "top", window = ${window} })`,
		"windowing.raise: Failed to raise client",
	)
}

export function close_client(client: client_reference) {
	return dispatch_to_client(
		client,
		(window) => `hl.dsp.window.close({ window = ${window} })`,
		"windowing.close: Failed to close client",
	)
}

export async function focus_client_and_toggle_fullscreen(
	client: AstalHyprland.Client,
): Promise<result<void>> {
	const focused = await focus_client(client)
	if (!focused.ok) return focused
	return dispatch_to_client(
		client,
		(window) => `hl.dsp.window.fullscreen({ window = ${window} })`,
		"windowing.fullscreen: Failed to toggle fullscreen",
	)
}

export function move_client_to_workspace(
	client: client_reference,
	workspace_id: number,
): Promise<result<void>> {
	return dispatch_to_client(
		client,
		(window) =>
			`hl.dsp.window.move({ workspace = ${workspace_id}, follow = false, window = ${window} })`,
		"windowing.move: Failed to move client",
	)
}

export function create_window_client_list(
	exclusive_workspace: Accessor<boolean>,
) {
	install_placement_tracker()
	const focused_workspace_id = createBinding(hyprland, "focusedWorkspace").as(
		(workspace) => workspace?.id ?? null,
	)
	return createMemo(
		() => {
			client_placement_version()
			const sorted = sort_by_workspace(eligible_clients())
			if (!exclusive_workspace()) return sorted

			const id = focused_workspace_id()
			if (id === null) return sorted
			return sorted.filter((client) => get_client_workspace_id(client) === id)
		},
		{ equals: same_clients },
	)
}
