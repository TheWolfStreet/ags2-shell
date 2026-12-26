import app from "$lib/app"

import { createRoot } from "ags"
import { Gdk } from "ags/gtk4"

import GLib from "gi://GLib"
import Gio from "gi://Gio"
import { programArgs } from "system"

import { debounce } from "$lib/time"
import env from "$lib/env"
import { watch_live_monitors } from "$lib/hyprland"
import { attempt, log_error } from "$lib/result"

import { Wallpaper } from "widget/Wallpaper"

function monitor_key(monitor: Gdk.Monitor, index: number) {
	const geometry = monitor.get_geometry()
	return (
		monitor.get_connector() ??
		`${index}:${monitor.get_description() ?? "unknown"}:${geometry.x}x${geometry.y}`
	)
}

type wallpaper_slot = {
	monitor: Gdk.Monitor
	wallpaper: ReturnType<typeof Wallpaper.Window>
	dispose: () => void
}

const rearrange_delay_ms = 300

function mount_wallpaper(monitor: Gdk.Monitor): wallpaper_slot {
	const [wallpaper, dispose] = createRoot(
		(dispose) => [Wallpaper.Window({ gdkmonitor: monitor }), dispose] as const,
	)
	return { monitor, wallpaper, dispose }
}

function start_wallpaper_windows() {
	const active = new Map<string, wallpaper_slot>()

	const rearrange = () => {
		for (const slot of active.values()) slot.wallpaper.rearrange()
	}
	const rearrange_later = debounce(rearrange_delay_ms, rearrange)

	const sync = (monitors: Gdk.Monitor[]) => {
		const current = new Map(
			monitors.map((monitor, index) => [monitor_key(monitor, index), monitor]),
		)

		for (const [key, slot] of active) {
			const monitor = current.get(key)
			if (!monitor) {
				slot.dispose()
				active.delete(key)
			} else if (monitor !== slot.monitor) {
				slot.wallpaper.retarget(monitor)
				slot.monitor = monitor
			}
		}

		for (const [key, monitor] of current)
			if (!active.has(key)) active.set(key, mount_wallpaper(monitor))

		rearrange()
		rearrange_later.call()
	}

	let initial = true
	const stop_watch = watch_live_monitors((live) => {
		const mounted = attempt(() => sync(live))
		if (!log_error(mounted, "wallpaper: Failed to start windows") && initial)
			app.quit()
		initial = false
	})

	app.connect("shutdown", () => {
		rearrange_later.cancel()
		stop_watch()

		for (const slot of active.values()) slot.dispose()
		active.clear()
	})
}

const parent_name = programArgs
	.find((arg) => arg.startsWith("--parent-name="))
	?.slice("--parent-name=".length)

app.start({
	instanceName: `${env.app_name}-wallpaper-${GLib.uuid_string_random()}`,
	main() {
		const initialized = env.init()
		if (
			!log_error(initialized, "wallpaper: Failed to initialize environment")
		) {
			app.quit()
			return
		}

		const started = attempt(start_wallpaper_windows)
		if (!log_error(started, "wallpaper: Failed to start windows")) app.quit()

		if (parent_name) {
			const watch = Gio.bus_watch_name(
				Gio.BusType.SESSION,
				parent_name,
				Gio.BusNameWatcherFlags.NONE,
				null,
				() => app.quit(),
			)
			app.connect("shutdown", () => Gio.bus_unwatch_name(watch))
		}
	},
})
