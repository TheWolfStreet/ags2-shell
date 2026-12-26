import { createContext } from "node:vm"

import {
	capture_timer,
	type fake_timer,
	gnim,
	queued_idle,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"

export async function start_main(
	start_appearance: () => void,
	events: string[],
) {
	const first = {
		get_geometry: () => ({ x: 0, y: 0 }),
		get_connector: () => null,
	}
	const second = { ...first }
	const monitors = [first, second]
	const windows: { kind: string; monitor: object; live: boolean }[] = []
	const idles: (() => void)[] = []
	const popups: string[] = []
	const popup = (name: string) => ({ Window: () => popups.push(name) })
	const timeouts: fake_timer[] = []
	let main: () => Promise<void>
	let sync: (current: typeof monitors) => void
	let failed: () => void
	const shutdown: (() => void)[] = []
	const window =
		(kind: string) =>
		({ gdkmonitor }) => {
			const record = { kind, monitor: gdkmonitor, live: true }
			windows.push(record)
			gnim.onCleanup(() => {
				record.live = false
			})
		}
	const live_windows = (monitor: object) =>
		windows.filter((entry) => entry.monitor === monitor && entry.live)

	const app = {
		before_quit: async () => false,
		start(args) {
			main = args.main
		},
		get_dbus_connection: () => ({ get_unique_name: () => ":1.2" }),
		get_window: () => null,
		connect(_signal, callback) {
			shutdown.push(callback)
		},
	}

	const quit = {
		creations: Promise.resolve(),
		options: result.ok(undefined) as result.result<void>,
	}
	await load_module(
		"shell/main.tsx",
		{
			"$lib/wallpaper": {},
			"$shell/appearance": {
				default: () => {
					events.push("appearance")
					start_appearance()
				},
			},
			style: { init_css: () => events.push("css:init") },
			"$service/bluetooth_agent": {
				start_bluetooth_agent: () => {
					events.push("bluetooth")
					return result.ok(undefined)
				},
			},
			"$lib/app": { default: app },
			"$lib/env": {
				default: {
					app_name: "test",
					init: () => {
						events.push("env")
						return result.ok(undefined)
					},
				},
			},
			"$lib/files": { file_exists: () => true },
			"$lib/hyprland": {
				watch_live_monitors(callback, on_failure) {
					sync = callback
					failed = on_failure
					return () => {}
				},
			},
			ags: { createRoot: gnim.createRoot },
			"ags/process": { subprocess: () => ({ connect() {}, kill() {} }) },
			"gi://GLib": {
				default: {
					FileTest: {},
					file_test: () => true,
					get_monotonic_time: () => 0,
				},
			},
			"$lib/time": {
				idle: queued_idle(idles),
				timeout: capture_timer(timeouts),
			},
			"$shell/options": { flush_options: () => quit.options },
			"$service/screen_capture": {
				screen_capture: { shutdown: () => result.ok(undefined) },
			},
			"widget/Bar/components/Buttons/ColorPicker": { flush_colors() {} },
			"widget/Bar": { Bar: window("bar") },
			"widget/Dock": { Dock: { Window: window("dock") } },
			"widget/Desktop": {
				Desktop: {
					Window: window("desktop"),
					ContextMenuWindow: window("context menu"),
				},
			},
			"widget/Desktop/desktop_model": {
				stop_desktop_creations() {
					events.push("stop creates")
					return quit.creations
				},
				resume_desktop_creations: () => events.push("resume creates"),
				flush_layout: () => events.push("layout"),
			},
			"widget/Bar/components/DateMenu": { DateMenu: popup("date") },
			"widget/Bar/components/Launcher": { Launcher: popup("launcher") },
			"widget/Bar/components/Notifications": {
				Notifications: popup("notifications"),
			},
			"widget/Bar/components/Overview": { Overview: popup("overview") },
			"widget/Bar/components/QuickSettings": {
				QuickSettings: popup("quick settings"),
			},
			"widget/OSD": { OSD: popup("osd") },
			"widget/PowerMenu": {
				PowerMenu: {
					...popup("power"),
					VerificationModal: () => popups.push("verification"),
				},
			},
			"widget/Settings": {
				Settings: { preload: () => popups.push("preload") },
			},
		},
		createContext({ console, print() {}, WALLPAPER_BIN: "/wallpaper" }),
	)

	await main!()
	return {
		before_quit: app.before_quit,
		quit,
		first,
		second,
		monitors,
		live_windows,
		shutdown,
		sync: sync!,
		failed: failed!,
		schedules: () => idles.length,
		popups,
		drain() {
			while (idles.length) idles.shift()!()
		},
		timeouts,
	}
}
