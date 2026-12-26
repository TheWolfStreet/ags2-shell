import app from "$lib/app"
import { init_css } from "style"
import { watch_live_monitors } from "$lib/hyprland"
import "$lib/wallpaper"
import { start_bluetooth_agent } from "$service/bluetooth_agent"
import start_appearance from "$shell/appearance"
import env from "$lib/env"

import { createRoot } from "ags"
import { Gdk } from "ags/gtk4"
import { type Process, subprocess } from "ags/process"

import GLib from "gi://GLib"

import { idle, timeout, type timer } from "$lib/time"
import { file_exists } from "$lib/files"
import { attempt, log_error, type result } from "$lib/result"
import { describe_exit } from "$lib/text"

import { flush_options } from "$shell/options"

import { PowerMenu } from "widget/PowerMenu"
import { Launcher } from "widget/Bar/components/Launcher"
import { Notifications } from "widget/Bar/components/Notifications"
import { QuickSettings } from "widget/Bar/components/QuickSettings"
import { Settings } from "widget/Settings"
import { DateMenu } from "widget/Bar/components/DateMenu"
import { OSD } from "widget/OSD"
import { Overview } from "widget/Bar/components/Overview"
import { Bar } from "widget/Bar"
import { Dock } from "widget/Dock"
import { Desktop } from "widget/Desktop"
import {
	flush_layout,
	resume_desktop_creations,
	stop_desktop_creations,
} from "widget/Desktop/desktop_model"
import { flush_colors } from "widget/Bar/components/Buttons/ColorPicker"

import { screen_capture } from "$service/screen_capture"

const wallpaper_retry_base_ms = 1000
const wallpaper_retry_max_ms = 30_000
const wallpaper_stable_us = 30_000_000
const quit_delay_ms = 100
const popup_fallback_ms = 1000

const deferred_roots: (() => void)[] = []
let wallpaper_child: Process | null = null
let wallpaper_restart: timer | null = null
let wallpaper_failures = 0
let stopping = false
let ready = false
let quitting = false
let startup_failed = false
let popup_fallback: timer | null = null

function mount(build: () => void): () => void {
	return createRoot((dispose) => {
		build()
		return dispose
	})
}

function mount_deferred_windows(build: () => void) {
	deferred_roots.push(mount(build))
}

function mount_monitor_windows(monitor: Gdk.Monitor) {
	return [
		mount(() => Bar({ gdkmonitor: monitor })),
		mount(() => Desktop.Window({ gdkmonitor: monitor })),
		mount(() => Dock.Window({ gdkmonitor: monitor })),
		mount(() => Desktop.ContextMenuWindow({ gdkmonitor: monitor })),
	]
}

function start_monitor_windows() {
	const active = new Map<Gdk.Monitor, (() => void)[]>()

	const sync = (monitors: Gdk.Monitor[]) => {
		const current = new Set(monitors)

		for (const [monitor, windows] of active)
			if (!current.has(monitor)) {
				for (const dispose of windows) dispose()
				active.delete(monitor)
			}

		for (const monitor of current)
			if (!active.has(monitor))
				active.set(monitor, mount_monitor_windows(monitor))

		mount_popup_windows()
	}

	popup_fallback = timeout(popup_fallback_ms, mount_popup_windows)
	const stop_watch = watch_live_monitors(sync, mount_popup_windows)
	app.connect("shutdown", () => {
		popup_fallback?.cancel()
		popup_fallback = null
		stop_watch()
		for (const windows of active.values())
			for (const dispose of windows) dispose()

		active.clear()
	})
}

function mount_popup_windows() {
	if (!popup_fallback) return

	popup_fallback.cancel()
	popup_fallback = null
	const steps = [
		() =>
			mount_deferred_windows(() => {
				DateMenu.Window()
				PowerMenu.Window()
				if (!app.get_window("verification")) PowerMenu.VerificationModal()
				Notifications.Window()
				QuickSettings.Window()
				OSD.Window()
			}),
		() =>
			mount_deferred_windows(() => {
				Launcher.Window()
				Overview.Window()
			}),
		() => Settings.preload(),
	]

	const drain = () => {
		const step = steps.shift()
		if (!step) return

		step()
		idle(drain)
	}

	idle(() => idle(drain))
}

function stop_shell_children() {
	ready = false
	stopping = true
	wallpaper_restart?.cancel()
	wallpaper_restart = null

	const child = wallpaper_child
	wallpaper_child = null
	if (child)
		log_error(
			attempt(() => child.kill()),
			"wallpaper: Failed to stop child",
		)

	for (const dispose of deferred_roots.splice(0)) dispose()
}

async function take_screenshot(scope: "focused" | "area") {
	const taken = await screen_capture.screenshot({ scope })
	return taken.ok ? taken.value : `Screenshot failed: ${taken.err}`
}

async function toggle_recording(scope: "focused" | "area") {
	if (screen_capture.recording || screen_capture.starting) {
		const stopped = screen_capture.stop_recording()
		return stopped.ok ? "accepted" : `Recording failed: ${stopped.err}`
	}

	const started = await screen_capture.start_recording({ scope })
	return started.ok ? started.value : `Recording failed: ${started.err}`
}

app.before_quit = async () => {
	quitting = true
	try {
		await stop_desktop_creations()
		const options = await flush_options()
		if (
			!log_error(options, "shell.quit: Failed to flush options") &&
			!startup_failed
		)
			return false

		const recording = await screen_capture.shutdown()
		log_error(recording, "shell.quit: Failed to stop recorder")
		await flush_colors()
		await flush_layout()

		if (
			!log_error(
				await flush_options(),
				"shell.quit: Failed to flush options",
			) &&
			!startup_failed
		) {
			screen_capture.cancel_shutdown()
			return false
		}

		stopping = true
		return true
	} finally {
		if (!stopping) {
			resume_desktop_creations()
			quitting = false
		}
	}
}

function wallpaper_command(name: string) {
	const parent_arg = `--parent-name=${name}`
	if (
		typeof WALLPAPER_BIN !== "undefined" &&
		GLib.file_test(WALLPAPER_BIN, GLib.FileTest.IS_EXECUTABLE)
	)
		return [WALLPAPER_BIN, parent_arg]

	const source_root = GLib.getenv("AGS2SHELL_STYLES") ?? GLib.get_current_dir()
	const source_entry = GLib.build_filenamev([
		source_root,
		"shell",
		"wallpaper.tsx",
	])
	if (!file_exists(source_entry)) return null
	return [
		"env",
		"-C",
		source_root,
		"ags",
		"run",
		"--gtk",
		"4",
		"shell/wallpaper.tsx",
		"--",
		parent_arg,
	]
}

function schedule_wallpaper_restart() {
	const delay_ms = Math.min(
		wallpaper_retry_max_ms,
		wallpaper_retry_base_ms * 2 ** wallpaper_failures,
	)
	wallpaper_failures++
	wallpaper_restart = timeout(delay_ms, start_wallpaper)
}

function start_wallpaper() {
	wallpaper_restart = null
	if (stopping || wallpaper_child) return

	const name = app.get_dbus_connection()?.get_unique_name()
	if (!name) {
		console.error("wallpaper: No session bus name for parent shell")
		return
	}

	const command = wallpaper_command(name)
	if (!command) {
		console.error("wallpaper: Could not locate shell/wallpaper.tsx")
		schedule_wallpaper_restart()
		return
	}

	const child_stderr = (error: unknown) =>
		console.error("wallpaper: Child stderr:", error)
	const started = attempt(() => subprocess(command, print, child_stderr))
	if (!log_error(started, "wallpaper: Failed to start child")) {
		schedule_wallpaper_restart()
		return
	}

	const process = started.value
	const started_us = GLib.get_monotonic_time()
	wallpaper_child = process
	process.connect("exit", (_process, code, signaled) => {
		if (wallpaper_child !== process) return

		wallpaper_child = null
		if (stopping) return

		const reason = describe_exit(code, signaled)
		console.error(`wallpaper: Child exited with ${reason}`)
		const elapsed_us = GLib.get_monotonic_time() - started_us
		if (elapsed_us >= wallpaper_stable_us) wallpaper_failures = 0
		schedule_wallpaper_restart()
	})
}

function start_shell(): result<void> {
	const initialized = env.init()
	if (!initialized.ok) return initialized
	return attempt(() => {
		init_css()
		start_appearance()

		log_error(
			start_bluetooth_agent(),
			"bluetooth.agent: Failed to register with bluez",
		)
	})
}

app.start({
	instanceName: env.app_name,
	async main() {
		const started = start_shell()
		if (!log_error(started, "shell.startup: Failed to initialize")) {
			startup_failed = true
			app.quit()
			return
		}

		start_wallpaper()
		start_monitor_windows()
		app.connect("shutdown", stop_shell_children)
		ready = true
	},
	requestHandler(argv: string[], res: (response: string) => void) {
		const [request, ...rest] = argv
		if (!ready || quitting || stopping) {
			res("Shell is starting or stopping")
			return
		}

		switch (request) {
			case "launcher-search": {
				const query = rest.join(" ")
				if (!app.get_window("launcher"))
					mount_deferred_windows(() => Launcher.Window())
				Launcher.set_search_query(query)
				break
			}
			case "shutdown":
				if (!app.get_window("verification"))
					mount_deferred_windows(() => PowerMenu.VerificationModal())
				PowerMenu.request_action_confirmation("shutdown")
				break
			case "quit":
				res("accepted")
				timeout(quit_delay_ms, () => app.quit())
				return
			case "record":
				void toggle_recording("focused").then(res)
				return
			case "record-area":
				void toggle_recording("area").then(res)
				return
			case "screenshot":
				void take_screenshot("focused").then(res)
				return
			case "screenshot-area":
				void take_screenshot("area").then(res)
				return
			default:
				res(`Unknown request: ${request}`)
				return
		}

		res("accepted")
	},
})
