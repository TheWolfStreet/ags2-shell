import { createExternal } from "ags"

import Gio from "gi://Gio"
import GioUnix from "gi://GioUnix"
import GLib from "gi://GLib"
import type AstalHyprland from "gi://AstalHyprland"

import { hyprland } from "$lib/hyprland"
import {
	attempt,
	attempt_async,
	confirmed,
	log_error,
	log_error_async,
	ok,
	type result,
} from "$lib/result"
import { debounce } from "$lib/time"
import {
	focus_client,
	get_client_workspace_id,
	move_client_to_workspace,
} from "$lib/windowing"
import { base_name, desktop_stem } from "$lib/text"

import { launch_default, trash_uri } from "widget/Desktop/file_operations"

const refresh_debounce_ms = 120

async function read_trash_has_items(): Promise<result<boolean>> {
	const dir = Gio.File.new_for_uri(trash_uri)
	const opened = await attempt_async(() =>
		dir.enumerate_children_async(
			"standard::name",
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_DEFAULT,
			null,
		),
	)
	if (!opened.ok) return opened

	const enumerator = opened.value
	const items = await attempt_async(() =>
		enumerator.next_files_async(1, GLib.PRIORITY_DEFAULT, null),
	)
	const closed = confirmed(
		await attempt_async(() =>
			enumerator.close_async(GLib.PRIORITY_DEFAULT, null),
		),
		"Failed to close Trash enumeration",
	)
	if (!closed.ok) return closed
	if (!items.ok) return items
	return ok(items.value.length > 0)
}

export const has_items = createExternal(false, (set) => {
	let refresh_sequence = 0
	const refresh = debounce(refresh_debounce_ms, async () => {
		const sequence = ++refresh_sequence
		const result = await read_trash_has_items()
		if (sequence !== refresh_sequence) return

		if (log_error(result, "dock.trash.refresh: Failed to refresh trash state"))
			set(result.value)
	})
	void refresh.flush()

	let watcher: Gio.FileMonitor | null = null
	const watched = attempt(() => {
		const dir = Gio.File.new_for_uri(trash_uri)
		watcher = dir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null)
		watcher.connect("changed", () => refresh.call())
	})
	log_error(watched, `dock.trash.watch: Failed to watch ${trash_uri}`)
	return () => {
		refresh_sequence++
		refresh.cancel()
		watcher?.cancel()
	}
})

export function open_trash() {
	log_error_async(
		open_or_focus_trash(),
		"dock.trash.open: Failed to open or focus trash",
	)
}

function file_manager_identities() {
	const app = Gio.AppInfo.get_default_for_type("inode/directory", false)
	const app_id = app?.get_id()
	const id = app_id == null ? undefined : desktop_stem(app_id).toLowerCase()
	const wm_class = app_id
		? GioUnix.DesktopAppInfo.new(app_id)?.get_startup_wm_class()?.toLowerCase()
		: null

	const path = app?.get_executable()
	const executable = path ? base_name(path).toLowerCase() : undefined
	return [id, wm_class, executable].filter((value) => !!value)
}

function find_trash_window(): result<AstalHyprland.Client | undefined> {
	return attempt(() => {
		const identities = file_manager_identities()
		return hyprland.clients.find(
			(client) =>
				client.get_title() === "Trash" &&
				identities.includes(client.get_class()?.toLowerCase()),
		)
	})
}

async function focus_on_workspace(
	client: AstalHyprland.Client,
	workspace_id: number,
): Promise<result<void>> {
	if (get_client_workspace_id(client) !== workspace_id) {
		const moved = await move_client_to_workspace(client, workspace_id)
		if (!moved.ok) return moved
	}
	return focus_client(client)
}

async function open_or_focus_trash(): Promise<result<void>> {
	const found = find_trash_window()
	const workspace_id = hyprland.focusedWorkspace?.id
	if (
		log_error(found, "dock.trash.find: Failed to find Trash window") &&
		found.value &&
		workspace_id != null
	)
		return focus_on_workspace(found.value, workspace_id)
	return launch_default(trash_uri, "No application could open Trash")
}
