import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import {
	create_jsx,
	emitter,
	gnim,
	mount,
	flush_ticks as settle,
	push_idle,
} from "../helpers.ts"

const path = "/mock/Desktop/keep"
const missing = "/mock/Desktop/missing"
const file = { name: "keep", path }
const desktop_directory = "/mock/Desktop"

const unexpected = [
	"clear_clipboard_file_payload",
	"create_desktop_folder",
	"create_desktop_launcher",
	"create_desktop_text_file",
	"remove_desktop_entries",
	"open_path",
	"read_clipboard_file_payload",
	"rename_file",
	"transfer_desktop_files",
	"write_clipboard_file_payload",
]

function metrics(columns, rows = 8) {
	return {
		rows,
		columns,
		cell_width: 100,
		cell_height: 100,
		offset_x: 0,
		offset_y: 0,
		padding_bottom: 0,
	}
}

function desktop_entry(name: string) {
	return { name, path: `${desktop_directory}/${name}` }
}

type file_monitor = {
	path: string
	flags: number
	cancelled: boolean
	changed: (...args: unknown[]) => void
}

function fake_gio(existing: Set<string>, monitors: file_monitor[]) {
	function file_at(file_path: string) {
		return {
			path: file_path,
			query_exists: () => existing.has(file_path),
			equal: (other) => other.path === file_path,
			get_parent: () => {
				if (file_path === "/") return null
				return file_at(file_path.slice(0, file_path.lastIndexOf("/")) || "/")
			},
			monitor_directory: (flags) => {
				const monitor: file_monitor = {
					path: file_path,
					flags,
					cancelled: false,
					changed: () => {},
				}
				monitors.push(monitor)
				return {
					connect: (_event, fn) => {
						monitor.changed = fn
					},
					cancel: () => {
						monitor.cancelled = true
					},
				}
			},
		}
	}
	return {
		File: { new_for_path: file_at },
		FileMonitorEvent: { RENAMED: 8 },
		FileMonitorFlags: { NONE: 0, WATCH_MOVES: 8 },
	}
}

function slot_total({ rows, columns }: { rows: number; columns: number }) {
	return rows * columns
}

async function desktop_fixture(
	t: TestContext,
	{
		existing_paths = ["/", "/mock", desktop_directory],
		empty_layout = false,
	} = {},
) {
	const saved = JSON.stringify({
		placements: {
			[path]: { monitor: "monitor:screen", slot: 17 },
			[missing]: { monitor: "monitor:screen", slot: 19 },
		},
		columns: { "monitor:screen": 4 },
	})

	let disk = empty_layout ? "{}" : saved
	let save: () => void
	let delay: Promise<void> | undefined
	const snapshots: string[] = []
	let saves = 0
	let write_mode: "ok" | "false" | "throw" = "ok"
	let refresh_pending: () => void = () => {}

	const errors: unknown[][] = []
	const existing = new Set(existing_paths)
	const monitors: file_monitor[] = []
	const idles: (() => void)[] = []
	const scans: ((value: unknown) => void)[] = []
	const calls: unknown[][] = []

	const clipboard = {
		local: true,
		content: "content",
		changed: () => {},
		connect: (_name, fn) => {
			clipboard.changed = fn
			return 7
		},
		disconnect: () => {},
		is_local: () => clipboard.local,
		get_content: () => clipboard.content,
	}

	const operations: Record<string, (...args: any[]) => any> = {}
	for (const name of unexpected)
		operations[name] = () => {
			throw new Error(`unexpected ${name}`)
		}

	const monitor = emitter({
		fields: {
			geometry: { x: 0, y: 0, width: 400, height: 900 },
			connector: "screen" as string | null,
			get_geometry() {
				return this.geometry
			},
			get_connector() {
				return this.connector
			},
		},
	})

	const leading_monitors: (typeof monitor)[] = []
	const focused: unknown[] = []
	const hyprland = emitter({
		fields: {
			monitors: [{ name: "screen" }],
			cursorPosition: { x: 0, y: 0 },
		},
	})

	const fixed = (value) => gnim.createState(value)[0]
	const options = {
		theme: { padding: fixed(0), spacing: fixed(0) },
		font: fixed("11"),
		bar: { position: fixed("top") },
		taskbar: { location: fixed("none") },
		dock: { mode: fixed("none") },
		desktop: { iconSize: fixed("small"), enabled: true },
	}

	const app = emitter({
		fields: { get_monitors: () => [...leading_monitors, monitor] },
	})

	const gtk = {
		Gdk: {
			Display: {
				get_default: () => ({
					get_clipboard: () => clipboard,
				}),
			},
		},
		Gtk: {},
		Astal: {
			Layer: { BOTTOM: 0 },
			Exclusivity: { IGNORE: 0 },
			Keymode: { ON_DEMAND: 0 },
			WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
		},
	}

	const time = {
		idle: push_idle(idles),
		debounce: (duration, fn) => {
			let pending = false
			const run = () => {
				pending = false
				void fn()
			}
			if (duration === 500) save = run
			else
				refresh_pending = () => {
					if (pending) run()
				}
			return {
				call: () => {
					pending = true
					if (duration === 500) saves++
				},
				cancel: () => {
					pending = false
				},
			}
		},
	}

	const glib = {
		FileTest: { EXISTS: 1 },
		file_test: (_path: string, _flags: number) => true,
		file_set_contents: (_name, value) => {
			if (write_mode === "throw") throw new Error("disk unavailable")
			if (write_mode === "false") return false

			disk = value
			return true
		},
	}

	const file_operations = {
		desktop_path: desktop_directory,
		load_desktop_files: () => new Promise((resolve) => scans.push(resolve)),
		...Object.fromEntries(
			unexpected.map((name) => [
				name,
				(...args) => {
					calls.push([name, ...args])
					return operations[name](...args)
				},
			]),
		),
	}

	const setup_log = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	const geometry = await load_module("widget/Desktop/grid_geometry.ts")
	const desktop = await load_module("widget/Desktop/desktop_model.ts", {
		"$lib/app": { default: app },
		ags: gnim,
		"ags/file": {
			readFile: () => disk,
			async writeFileAsync(_name, value) {
				snapshots.push(value)
				await delay
				if (write_mode === "throw") throw new Error("disk unavailable")

				disk = value
			},
		},
		"ags/gtk4": gtk,
		"$lib/time": time,
		"gi://Gio": { default: fake_gio(existing, monitors) },
		"gi://GLib": { default: glib },
		"$lib/files": {
			file_exists: (path) => glib.file_test(path, glib.FileTest.EXISTS),
		},
		"$lib/env": { default: { paths: { cache: "/mock/cache" } } },
		"./file_operations": file_operations,
		"./grid_geometry": geometry,
	})

	const index = await load_module("widget/Desktop/index.tsx", {
		"$lib/app": { default: app },
		ags: gnim,
		"ags/gtk4": gtk,
		"ags/gtk4/jsx-runtime": create_jsx(),
		"$lib/time": time,
		"gi://AstalHyprland": { default: {} },
		"$lib/windowing": {
			focus_client: (client) => focused.push(client),
			schedule_monitor_window_release: () => {},
		},
		"$lib/gtk": {
			input_surface_css: "background: rgba(0, 0, 0, 0.01);",
			parse_font: () => ({ family: "Sans", size: 11 }),
		},
		"$lib/hyprland": { hyprland },
		"$shell/options": {
			default: options,
			scale_factor: fixed(1),
		},
		"widget/Dock": { dock_window_thickness: () => 0 },
		"./components/Grid": {
			attach_desktop_keyboard: () => {},
			DesktopGrid: () => null,
		},
		"./components/ContextMenu": { DesktopContextMenu: () => null },
		"./desktop_model": desktop,
		"./grid_geometry": geometry,
	})

	setup_log.mock.restore()
	return {
		desktop,
		operations,
		calls,
		clipboard,
		monitors,
		existing,
		app,
		window(gdkmonitor = monitor) {
			const mounted = mount(() => index.Desktop.Window({ gdkmonitor }))
			return Object.assign(mounted.tree, { dispose: mounted.dispose })
		},
		leading_monitors,
		set_connector: (name: string | null) => {
			monitor.connector = name
			monitor.emit("notify::connector")
		},
		resize_monitor: (width: number, height: number) => {
			monitor.geometry = { x: 0, y: 0, width, height }
			monitor.emit("notify::geometry")
		},
		hyprland,
		focused,
		client_added: (client) => hyprland.emit("client-added", client),
		grid: (id = "monitor:screen") => desktop.desktop_grid_of(id),
		layout: () => JSON.parse(disk),
		saves: () => saves,
		errors: () => errors,
		save_errors: () =>
			errors.filter(([tag]) => String(tag).startsWith("desktop.save:")),
		fail_writes: (mode: "ok" | "false" | "throw") => {
			write_mode = mode
		},
		flush: () => app.emit("shutdown"),
		save: () => save(),
		snapshots,
		hold_write() {
			let release: () => void
			delay = new Promise<void>((resolve) => {
				release = resolve
			})
			return release!
		},
		flush_idle: () => {
			for (const fn of idles.splice(0)) fn()
		},
		resize: (next, id = "monitor:screen") =>
			desktop.resize_desktop_grid(id, metrics(next)),
		refresh: () => {
			monitors.at(-1)!.changed()
			refresh_pending()
		},
		flush_refresh: () => refresh_pending(),
		rename(source: string, target: string) {
			monitors
				.at(-1)!
				.changed(
					null,
					{ get_path: () => source },
					{ get_path: () => target },
					8,
				)
		},
		scan: async (value, index = 0) => {
			assert.ok(scans[index], `scan ${index} not requested`)
			scans[index](value.ok === false ? value : { ok: true, value })
			await settle()
		},
		scans: () => scans.length,
		settle,
		capture: async (run: () => unknown) => {
			const capture = t.mock.method(console, "error", (...args) =>
				errors.push(args),
			)
			try {
				await run()
				await settle()
			} finally {
				capture.mock.restore()
			}
		},
	}
}

test("window before initial scan does not reset saved slots or save an empty layout", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	assert.equal(fixture.saves(), 0)
	assert.equal(fixture.grid().positions[path], 17)

	await fixture.scan([file])
	assert.equal(fixture.grid().positions[path], 17)

	fixture.flush()
	assert.equal(fixture.layout().placements[path].slot, 17)
	assert.equal(fixture.layout().placements[missing], undefined)
})

test("load before window preserves positions and a confirmed empty scan prunes paths", async (t) => {
	const fixture = await desktop_fixture(t)
	await fixture.scan([file])
	fixture.window()
	assert.equal(fixture.grid().positions[path], 17)

	fixture.refresh()
	await fixture.scan([], 1)
	fixture.flush()
	assert.deepEqual(fixture.layout().placements, {})
})

test("a scan before the first monitor assigns only new icons to the live primary", async (t) => {
	for (const empty_layout of [false, true]) {
		const fixture = await desktop_fixture(t, { empty_layout })
		const a = desktop_entry("a")
		const b = desktop_entry("b")
		await fixture.scan([a, b, file])
		await fixture.desktop.flush_layout()
		assert.equal(fixture.layout().placements?.[a.path], undefined)
		assert.equal(fixture.layout().placements?.[b.path], undefined)

		fixture.set_connector("laptop")
		fixture.window()
		const grid = fixture.grid("monitor:laptop")
		assert.equal(grid.positions[a.path], 0)
		assert.equal(grid.positions[b.path], grid.metrics.columns)
		await fixture.desktop.flush_layout()
		const saved = fixture.layout().placements
		assert.equal(saved[a.path].monitor, "monitor:laptop")
		assert.equal(saved[b.path].monitor, "monitor:laptop")
		if (!empty_layout)
			assert.deepEqual(saved[path], { monitor: "monitor:screen", slot: 17 })

		fixture.desktop.set_desktop_monitors(["monitor:laptop", "monitor:screen"])
		assert.deepEqual(
			fixture.grid("monitor:laptop").files,
			empty_layout ? [a, b, file] : [a, b],
		)
	}
})

test("rejected initial scan retains layout until a successful retry", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.capture(() =>
		fixture.scan({ ok: false, err: new Error("directory unavailable") }),
	)
	assert.equal(fixture.saves(), 0)
	assert.equal(fixture.grid().positions[path], 17)
	assert.equal(
		fixture.errors()[0][0],
		"desktop.load_desktop_files: Failed to load desktop files",
	)

	fixture.refresh()
	await fixture.scan([file], 1)
	fixture.flush()
	assert.equal(fixture.layout().placements[path].slot, 17)
	assert.equal(fixture.layout().placements[missing], undefined)
})

test("pre-scan geometry changes remap saved slots only after loaded files are known", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	fixture.resize(3)
	fixture.resize(5)
	assert.equal(fixture.saves(), 0)
	assert.equal(fixture.grid().positions[path], 17)

	await fixture.scan([file])
	fixture.flush()
	assert.equal(fixture.layout().placements[path].slot, 21)
	assert.equal(fixture.layout().columns["monitor:screen"], 5)
})

test("failed refresh after a loaded scan keeps the last good layout until retry", async (t) => {
	const fixture = await desktop_fixture(t)
	const added = desktop_entry("added")
	fixture.window()
	await fixture.scan([file])
	const saves = fixture.saves()
	fixture.refresh()
	await fixture.capture(() =>
		fixture.scan({ ok: false, err: new Error("temporary scan failure") }, 1),
	)
	assert.equal(fixture.grid().positions[path], 17)
	assert.deepEqual(fixture.grid().files, [file])
	assert.equal(fixture.saves(), saves)

	fixture.refresh()
	await fixture.scan([file, added], 2)
	assert.equal(fixture.grid().positions[path], 17)
	assert.deepEqual(fixture.grid().files, [file, added])

	fixture.flush()
	assert.equal(fixture.layout().placements[path].slot, 17)
})

test("late stale scan cannot overwrite a newer successful refresh", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	fixture.refresh()
	await fixture.scan([file], 1)
	await fixture.scan([], 0)
	assert.equal(fixture.grid().positions[path], 17)
	fixture.flush()
	assert.equal(fixture.layout().placements[path].slot, 17)
})

test("layout write returning false is reported and leaves the saved layout untouched", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan([file])
	fixture.fail_writes("false")
	await fixture.capture(() => fixture.flush())
	assert.equal(fixture.layout().placements[missing].slot, 19)

	const errors = fixture.save_errors()
	assert.equal(errors.length, 1)
	assert.equal(errors[0][0], "desktop.save: Failed to save desktop layout")
	assert.equal((errors[0][1] as Error).message, "Layout write returned false")
})

test("layout write that throws is reported with the original error", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan([file])
	fixture.fail_writes("throw")
	await fixture.capture(() => fixture.desktop.flush_layout())
	const errors = fixture.save_errors()
	assert.equal(errors.length, 1)
	assert.equal((errors[0][1] as Error).message, "disk unavailable")

	fixture.fail_writes("ok")
	await fixture.desktop.flush_layout()
	assert.equal(fixture.snapshots.length, 2)
	assert.equal(fixture.layout().placements[missing], undefined)
})

test("layout flush waits for one outstanding write and persists the newest edit", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan([file])

	const release = fixture.hold_write()
	fixture.save()
	fixture.resize(5)
	fixture.resize(6)
	const flushed = fixture.desktop.flush_layout()
	assert.equal(fixture.snapshots.length, 1)
	assert.equal(fixture.layout().columns["monitor:screen"], 4)

	release()
	await flushed
	assert.equal(fixture.snapshots.length, 2)
	assert.deepEqual(fixture.layout().columns, { "monitor:screen": 6 })
})

test("icons of a disconnected monitor are projected onto the primary grid", async (t) => {
	const fixture = await desktop_fixture(t)
	const a = desktop_entry("a")
	const b = desktop_entry("b")
	const c = desktop_entry("c")
	const d = desktop_entry("d")
	const e = desktop_entry("e")

	fixture.resize(2, "monitor:screen")
	fixture.resize(2, "monitor:gone")
	fixture.resize(2, "monitor:gone2")
	fixture.desktop.set_desktop_monitors([
		"monitor:screen",
		"monitor:gone",
		"monitor:gone2",
	])
	await fixture.scan([a, e, b, c, d])

	fixture.desktop.move_desktop_files({
		to: "monitor:gone2",
		paths: [e.path],
		slot: 0,
	})
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [b.path, c.path, d.path],
		slot: 0,
	})
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [c.path],
		slot: 3,
	})

	fixture.desktop.set_desktop_monitors(["MONITOR:Screen "])
	const grid = fixture.grid()
	assert.deepEqual(
		grid.files.map((item) => item.name),
		["a", "b", "e", "c", "d"],
	)
	assert.deepEqual(grid.positions, {
		[a.path]: 0,
		[b.path]: 1,
		[e.path]: 2,
		[c.path]: 3,
		[d.path]: 4,
	})

	fixture.desktop.set_desktop_monitors(["monitor:screen"])
	assert.deepEqual(
		fixture.grid().files.map((item) => item.name),
		["a", "b", "e", "c", "d"],
	)

	fixture.desktop.move_desktop_files({
		to: "monitor:screen",
		paths: [b.path],
		slot: 1,
	})
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(b.path),
		"monitor:screen",
	)
	assert.equal(fixture.grid().positions[b.path], 1)

	fixture.desktop.set_desktop_monitors(["monitor:screen", "monitor:gone"])
	assert.deepEqual(
		fixture.grid().files.map((item) => item.name),
		["a", "b", "e"],
	)
})

test("a cross-monitor drop grows the target grid to fit the incoming icons", async (t) => {
	const fixture = await desktop_fixture(t)
	const a = desktop_entry("a")
	const b = desktop_entry("b")
	const c = desktop_entry("c")
	fixture.resize(2, "monitor:screen")
	fixture.desktop.resize_desktop_grid("monitor:small", metrics(2, 1))
	fixture.desktop.set_desktop_monitors(["monitor:screen", "monitor:small"])
	await fixture.scan([a, b, c])

	fixture.desktop.move_desktop_files({
		to: "monitor:small",
		paths: [a.path],
		slot: 1,
	})

	const saves = fixture.saves()
	fixture.desktop.resize_desktop_grid("monitor:small", metrics(2, 1))
	assert.equal(fixture.saves(), saves)

	fixture.desktop.move_desktop_files({
		to: "monitor:small",
		paths: [b.path, c.path],
		slot: 1,
		anchor: c.path,
	})
	fixture.flush()
	assert.deepEqual(
		[a, b, c].map((item) => fixture.layout().placements[item.path]),
		[
			{ monitor: "monitor:small", slot: 1 },
			{ monitor: "monitor:small", slot: 0 },
			{ monitor: "monitor:small", slot: 3 },
		],
	)
})

test("moving icons swaps within a monitor and reassigns them across monitors", async (t) => {
	const fixture = await desktop_fixture(t)
	const a = desktop_entry("a")
	const b = desktop_entry("b")
	const c = desktop_entry("c")
	fixture.resize(2, "monitor:screen")
	fixture.resize(3, "monitor:other")
	fixture.desktop.set_desktop_monitors(["monitor:screen", "monitor:other"])
	await fixture.scan([a, b, c])
	assert.deepEqual(fixture.grid().positions, {
		[a.path]: 0,
		[b.path]: 2,
		[c.path]: 4,
	})

	fixture.desktop.move_desktop_files({
		to: "monitor:screen",
		paths: [a.path, a.path, ""],
		slot: 2,
	})
	assert.deepEqual(fixture.grid().positions, {
		[a.path]: 2,
		[b.path]: 0,
		[c.path]: 4,
	})

	fixture.desktop.move_desktop_files({
		to: "Monitor:Other",
		paths: [b.path, c.path],
		slot: 4,
		anchor: c.path,
	})
	assert.deepEqual(fixture.grid("monitor:other").positions, {
		[b.path]: 1,
		[c.path]: 7,
	})
	assert.equal(fixture.desktop.monitor_of_desktop_path(c.path), "monitor:other")
	assert.equal(fixture.desktop.monitor_of_desktop_path(""), null)
	assert.deepEqual(fixture.grid().positions, { [a.path]: 2 })

	fixture.desktop.move_desktop_files({
		to: "monitor:screen",
		paths: [],
		slot: 0,
	})
	fixture.desktop.move_desktop_files({
		to: "monitor:unknown",
		paths: [a.path],
		slot: 0,
	})
	assert.deepEqual(fixture.grid().positions, { [a.path]: 2 })
})

test("external rename keeps the slot through debounce and transfers it on confirmation", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.resize(4)
	await fixture.scan([file])
	const next = desktop_entry("next")
	fixture.rename(file.path, next.path)
	assert.equal(fixture.grid().positions[file.path], 17)
	assert.equal(fixture.grid().positions[next.path], undefined)
	fixture.flush_refresh()
	await fixture.scan([next], 1)
	assert.equal(fixture.grid().positions[next.path], 17)
	assert.equal(fixture.grid().positions[file.path], undefined)
})

test("editor backup renames cannot steal a replaced document's secondary slot", async (t) => {
	for (const keep_backup of [true, false]) {
		const fixture = await desktop_fixture(t)
		fixture.resize(4)
		fixture.resize(4, "primary")
		fixture.desktop.set_desktop_monitors(["primary", "monitor:screen"])
		const backup = desktop_entry("keep~")
		await fixture.scan([file])
		fixture.refresh()
		fixture.rename(path, backup.path)
		await fixture.scan([backup], 1)
		await fixture.desktop.flush_layout()
		assert.deepEqual(fixture.layout().placements[path], {
			monitor: "monitor:screen",
			slot: 17,
		})

		fixture.flush_refresh()
		await fixture.scan(keep_backup ? [file, backup] : [file], 2)
		assert.equal(fixture.grid().positions[path], 17)
		assert.equal(
			fixture.desktop.monitor_of_desktop_path(backup.path),
			keep_backup ? "primary" : null,
		)
	}
})

test("a committed rename invalidates an older scan", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.desktop.set_desktop_monitors(["monitor:screen"])
	const a = desktop_entry("a")
	await fixture.scan([a])
	fixture.refresh()

	fixture.operations.rename_file = () => result.ok(desktop_entry("b").path)
	const { rename } = fixture.desktop.desktop_interaction
	rename.begin(a.path)
	rename.set_value("b")
	rename.commit()
	await fixture.scan([a], 1)
	assert.equal(fixture.grid().files[0].name, "b")
	assert.equal(fixture.grid().files[0].path, desktop_entry("b").path)

	fixture.flush_refresh()
	await fixture.scan([desktop_entry("b")], 2)
	assert.equal(fixture.grid().files[0].name, "b")
})

test("a projected icon swaps with its displayed neighbor", async (t) => {
	const fixture = await desktop_fixture(t)
	const a = desktop_entry("a"),
		b = desktop_entry("b")
	fixture.resize(2)
	fixture.resize(2, "other")
	fixture.desktop.set_desktop_monitors(["monitor:screen", "other"])
	await fixture.scan([a, b])
	fixture.desktop.move_desktop_files({ to: "other", paths: [b.path], slot: 5 })
	fixture.desktop.set_desktop_monitors(["monitor:screen"])
	assert.equal(fixture.grid("other").metrics, null)

	const before = fixture.grid().positions
	fixture.desktop.move_desktop_files({
		to: "monitor:screen",
		paths: [b.path],
		slot: before[a.path],
	})
	assert.equal(fixture.grid().positions[b.path], before[a.path])
	assert.equal(fixture.grid().positions[a.path], before[b.path])
})

test("rename commits through the file layer, keeps the slot and follows the new path", async (t) => {
	const fixture = await desktop_fixture(t)
	const a = { ...desktop_entry("a.txt"), display_name: "Shown" }
	const launcher = { ...desktop_entry("app.desktop"), display_name: "App" }
	fixture.resize(2)
	fixture.desktop.set_desktop_monitors(["monitor:screen"])
	await fixture.scan([a, launcher])

	const { rename } = fixture.desktop.desktop_interaction
	rename.begin(a.path)
	assert.equal(rename.path.peek(), a.path)
	assert.equal(rename.value.peek(), "a.txt")
	assert.deepEqual(fixture.desktop.desktop_interaction.selected.peek(), [
		a.path,
	])

	rename.begin(a.path)
	assert.equal(rename.path.peek(), null)

	fixture.flush_idle()
	assert.equal(rename.path.peek(), a.path)

	rename.set_value("  a.txt ")
	rename.commit()
	assert.equal(rename.path.peek(), null)
	assert.deepEqual(fixture.calls, [])

	const slot = fixture.grid().positions[a.path]
	fixture.operations.rename_file = (_target, name) =>
		result.ok(`${desktop_directory}/${name}`)
	rename.begin(a.path)
	rename.set_value(" b.txt ")
	rename.commit()
	assert.deepEqual(fixture.calls, [["rename_file", a.path, "b.txt"]])
	assert.deepEqual(fixture.desktop.desktop_interaction.selected.peek(), [
		`${desktop_directory}/b.txt`,
	])
	assert.equal(rename.path.peek(), null)
	assert.deepEqual(
		fixture.desktop.desktop_file_by_path(`${desktop_directory}/b.txt`),
		{
			name: "b.txt",
			path: `${desktop_directory}/b.txt`,
			display_name: undefined,
		},
	)
	assert.equal(fixture.grid().positions[`${desktop_directory}/b.txt`], slot)

	rename.begin(launcher.path)
	rename.set_value("tool.DESKTOP")
	rename.commit()
	assert.equal(
		fixture.desktop.desktop_file_by_path(`${desktop_directory}/tool.DESKTOP`)
			.display_name,
		"App",
	)

	fixture.operations.rename_file = () => result.err("exists")
	rename.begin(`${desktop_directory}/b.txt`)
	rename.set_value("c.txt")
	await fixture.capture(() => rename.commit())
	assert.equal(rename.path.peek(), null)
	assert.deepEqual(fixture.desktop.desktop_interaction.selected.peek(), [
		`${desktop_directory}/b.txt`,
	])
	assert.equal(
		fixture.errors().at(-1)![0],
		"desktop.rename: Failed to rename desktop file",
	)

	rename.begin(launcher.path)
	rename.cancel()
	assert.equal(rename.path.peek(), null)
})

test("selection and rename invalidate delayed edits even when the same icon is reselected", async (t) => {
	const fixture = await desktop_fixture(t)
	const interaction = fixture.desktop.desktop_interaction
	const { rename } = interaction
	const initial = interaction.generation
	interaction.select([])
	assert.notEqual(interaction.generation, initial)
	const selected = interaction.generation
	rename.begin(path)
	assert.notEqual(interaction.generation, selected)
	rename.begin(path)
	assert.equal(rename.path.peek(), null)
	rename.begin(missing)
	rename.set_value("draft")
	fixture.flush_idle()
	assert.equal(rename.path.peek(), missing)
	assert.equal(rename.value.peek(), "draft")
	assert.deepEqual(interaction.selected.peek(), [missing])
})

test("removal prunes selection and rename of removed paths and reports failures", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.desktop.set_desktop_monitors(["monitor:screen"])
	const a = desktop_entry("a")
	const b = desktop_entry("b")
	await fixture.scan([a, b])
	const interaction = fixture.desktop.desktop_interaction
	interaction.select([a.path, b.path])
	interaction.rename.begin(a.path)
	interaction.select([a.path, b.path])

	fixture.operations.remove_desktop_entries = async () => ({
		removed_paths: [a.path],
		failures: [{ path: b.path, error: "busy" }],
	})
	await fixture.capture(async () => {
		const before = interaction.generation
		const removed = fixture.desktop.remove_desktop_files([a.path, b.path], {
			permanently: true,
		})
		assert.notEqual(interaction.generation, before)
		await fixture.settle()
		assert.deepEqual(interaction.selected.peek(), [b.path])
		assert.equal(interaction.rename.path.peek(), null)
		assert.deepEqual(fixture.grid().files, [a, b])
		await fixture.scan([b], 1)
		await removed
	})
	assert.deepEqual(fixture.calls.at(-1), [
		"remove_desktop_entries",
		[a.path, b.path],
		{ permanently: true },
	])
	assert.deepEqual(interaction.selected.peek(), [b.path])
	assert.equal(interaction.rename.path.peek(), null)
	assert.deepEqual(fixture.errors().at(-1), [
		"desktop.remove: Failed to remove files",
		[{ path: b.path, error: "busy" }],
	])

	await fixture.desktop.remove_desktop_files([])
	assert.equal(fixture.calls.length, 1)
})

test("a rescan drops selection and rename of vanished files", async (t) => {
	const fixture = await desktop_fixture(t)
	const a = desktop_entry("a")
	const b = desktop_entry("b")
	await fixture.scan([a, b])

	const interaction = fixture.desktop.desktop_interaction
	interaction.rename.begin(b.path)
	interaction.select([a.path, b.path])

	fixture.refresh()
	await fixture.scan([a], 1)
	assert.deepEqual(interaction.selected.peek(), [a.path])
	assert.equal(interaction.rename.path.peek(), null)
})

test("created entries are placed on the requesting monitor", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.resize(2, "monitor:side")
	await fixture.scan([])
	fixture.operations.create_desktop_folder = async () =>
		result.ok(`${desktop_directory}/New Folder`)
	fixture.operations.create_desktop_text_file = async () =>
		result.err("read-only")
	fixture.operations.create_desktop_launcher = async (spec) =>
		result.ok(`${desktop_directory}/${spec.name}.desktop`)

	assert.equal(
		await fixture.desktop.create_desktop_entry("monitor:side", {
			kind: "folder",
		}),
		`${desktop_directory}/New Folder`,
	)

	await fixture.scan([desktop_entry("New Folder")], 1)
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(`${desktop_directory}/New Folder`),
		"monitor:side",
	)

	await fixture.capture(async () => {
		assert.equal(
			await fixture.desktop.create_desktop_entry("monitor:side", {
				kind: "file",
			}),
			null,
		)
	})
	assert.equal(
		fixture.errors().at(-1)![0],
		"desktop.create: Failed to create desktop file",
	)
	assert.equal(
		await fixture.desktop.create_desktop_entry("monitor:side", {
			kind: "launcher",
			name: "Tool",
		}),
		`${desktop_directory}/Tool.desktop`,
	)
	assert.deepEqual(fixture.calls.at(-1), [
		"create_desktop_launcher",
		{ kind: "launcher", name: "Tool" },
	])
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(
			`${desktop_directory}/Tool.desktop`,
		),
		"monitor:side",
	)
})

test("quit drains confirmed entries through placement and refuses new creates until resumed", async (t) => {
	const fixture = await desktop_fixture(t)
	const { desktop, operations } = fixture
	const launcher = desktop_entry("Tool.desktop")
	let finish: (value: unknown) => void
	operations.create_desktop_launcher = () =>
		new Promise((resolve) => {
			finish = resolve
		})
	operations.create_desktop_folder = async () => result.ok(path)
	const pending = desktop.create_desktop_entry("side", {
		kind: "launcher",
		name: "Tool",
		command: "tool",
	})
	const folder = desktop.create_desktop_entry("main", { kind: "folder" })
	let drained = false
	const stopping = desktop.stop_desktop_creations().then(() => {
		drained = true
		return desktop.flush_layout()
	})
	assert.equal(await folder, path)
	await fixture.settle()
	assert.equal(drained, false)
	assert.equal(
		await desktop.create_desktop_entry("side", { kind: "folder" }),
		null,
	)
	assert.equal(fixture.calls.length, 2)

	finish!(result.ok(launcher.path))
	await stopping
	assert.equal(await pending, launcher.path)
	assert.equal(fixture.layout().placements[launcher.path].monitor, "side")
	assert.equal(fixture.layout().placements[path].monitor, "main")
	assert.equal(
		await desktop.create_desktop_entry("side", { kind: "folder" }),
		null,
	)
	desktop.resume_desktop_creations()
	assert.equal(
		await desktop.create_desktop_entry("side", { kind: "folder" }),
		path,
	)
	assert.equal(fixture.calls.length, 3)
})

test("an icon whose row disappears returns to its slot when the row does", async (t) => {
	const fixture = await desktop_fixture(t)
	const other = desktop_entry("other")
	fixture.window()
	await fixture.scan([file, other])
	const last = slot_total(fixture.grid().metrics) - 1
	const to = "monitor:screen"
	fixture.desktop.move_desktop_files({ to, paths: [path], slot: last })
	assert.equal(fixture.grid().positions[path], last)

	fixture.resize_monitor(400, 600)
	assert.ok(slot_total(fixture.grid().metrics) <= last)
	assert.notEqual(fixture.grid().positions[path], last)
	fixture.desktop.move_desktop_files({ to, paths: [other.path], slot: 5 })

	fixture.resize_monitor(400, 900)
	assert.equal(fixture.grid().positions[path], last)
	assert.equal(fixture.grid().positions[other.path], 5)

	fixture.resize_monitor(400, 600)
	fixture.desktop.move_desktop_files({ to, paths: [path], slot: 2 })
	fixture.resize_monitor(400, 900)
	assert.equal(fixture.grid().positions[path], 2)
})

test("files dropped from outside land on the free slots nearest the drop", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan([file])
	const { metrics, positions } = fixture.grid()
	const { columns, cell_width, cell_height, offset_x, offset_y } = metrics
	const taken = positions[path]
	const point = {
		x: offset_x + ((taken % columns) + 0.5) * cell_width,
		y: offset_y + (Math.floor(taken / columns) + 0.5) * cell_height,
	}
	const dropped = ["x", "y"].map((name) => desktop_entry(name))
	fixture.operations.transfer_desktop_files = async () => ({
		created_paths: dropped.map((item) => item.path),
		failures: [],
	})
	const imported = fixture.desktop.import_files_to_desktop({
		paths: ["/src/x", "/src/y"],
		to: "monitor:screen",
		operation: "move",
		point,
	})
	await fixture.settle()
	await fixture.scan([file, ...dropped], 1)
	await imported

	const placed = fixture.grid().positions
	assert.equal(placed[path], taken)
	const cells = [taken, ...dropped.map((item) => placed[item.path])].map(
		(slot) => [slot % columns, Math.floor(slot / columns)],
	)
	assert.equal(new Set(cells.map(String)).size, 3)
	for (const [column, row] of cells.slice(1))
		assert.equal(
			Math.abs(column - cells[0][0]) + Math.abs(row - cells[0][1]),
			1,
		)
})

test("drops made during another transfer wait for the scan that lists them", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan([file])
	const { metrics, positions } = fixture.grid()
	const corner = slot_total(metrics) - 1
	const center = (slot: number) => ({
		x: metrics.offset_x + ((slot % metrics.columns) + 0.5) * metrics.cell_width,
		y:
			metrics.offset_y +
			(Math.floor(slot / metrics.columns) + 0.5) * metrics.cell_height,
	})
	const a = desktop_entry("a")
	const finishes: ((result: unknown) => void)[] = []
	fixture.operations.transfer_desktop_files = () =>
		new Promise((resolve) => finishes.push(resolve))
	const start = (point?: { x: number; y: number }) =>
		fixture.desktop.import_files_to_desktop({
			paths: ["/src/a"],
			to: "monitor:screen",
			operation: "copy",
			point,
		})
	const transfers = [start(), start(center(corner)), start(center(1))]
	const hidden = `${desktop_directory}/.env`
	finishes[1]({ created_paths: [hidden, a.path], failures: [] })
	await fixture.settle()
	finishes[2]({
		created_paths: [],
		failures: [{ path: "/src/keep", error: "gone", destination: path }],
	})
	finishes[0]({ created_paths: [], failures: [] })
	await fixture.capture(async () => {
		await fixture.settle()
		await fixture.scan([file, a], 1)
		await Promise.all(transfers)
	})
	assert.equal(fixture.grid().positions[a.path], corner)
	assert.equal(fixture.grid().positions[path], positions[path])
})

async function drop_fixture(t: TestContext, files = [file]) {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan(files)
	const { metrics } = fixture.grid()
	const at = (slot: number) => ({
		x: metrics.offset_x + ((slot % metrics.columns) + 0.5) * metrics.cell_width,
		y:
			metrics.offset_y +
			(Math.floor(slot / metrics.columns) + 0.5) * metrics.cell_height,
	})
	let scans = 1
	const drop = async (
		result: { created_paths: string[]; failures: unknown[] },
		slot: number,
		after: (typeof file)[],
		to = "monitor:screen",
	) => {
		fixture.operations.transfer_desktop_files = async () => result
		await fixture.capture(async () => {
			const done = fixture.desktop.import_files_to_desktop({
				paths: ["/src/file"],
				to,
				operation: "copy",
				point: at(slot),
			})
			await fixture.settle()
			await fixture.scan(after, scans++)
			await done
		})
	}
	return { fixture, at, drop }
}

test("a drop leaves every other saved slot alone, even one out of sight", async (t) => {
	const { fixture, drop } = await drop_fixture(t)
	const last = slot_total(fixture.grid().metrics) - 1
	fixture.desktop.move_desktop_files({
		to: "monitor:screen",
		paths: [path],
		slot: last,
	})
	fixture.resize_monitor(400, 600)
	const added = desktop_entry("added")
	await drop({ created_paths: [added.path], failures: [] }, 5, [file, added])
	assert.equal(fixture.grid().positions[added.path], 5)

	fixture.resize_monitor(400, 900)
	assert.equal(fixture.grid().positions[path], last)
	assert.equal(fixture.grid().positions[added.path], 5)
})

test("a failed copy never moves the icon that already has its name", async (t) => {
	const { fixture, drop } = await drop_fixture(t)
	const before = fixture.grid().positions[path]
	const failures = [{ path: "/src/file", error: "gone", destination: path }]
	await drop({ created_paths: [], failures }, 7, [file], "monitor:side")
	assert.equal(fixture.desktop.monitor_of_desktop_path(path), "monitor:screen")
	assert.equal(fixture.grid().positions[path], before)
})

test("a drop on an icon shown for another monitor keeps that icon in place", async (t) => {
	const stray = desktop_entry("stray")
	const { fixture, drop } = await drop_fixture(t, [file, stray])
	fixture.resize(4, "monitor:gone")
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [stray.path],
		slot: 6,
	})
	assert.equal(fixture.grid().positions[stray.path], 6)

	const added = desktop_entry("added")
	const files = [added, file, stray]
	await drop({ created_paths: [added.path], failures: [] }, 6, files)
	assert.equal(fixture.grid().positions[stray.path], 6)
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(stray.path),
		"monitor:gone",
	)
	const { columns } = fixture.grid().metrics
	const slot = fixture.grid().positions[added.path]
	assert.ok([6 - 1, 6 + 1, 6 - columns, 6 + columns].includes(slot))
})

test("several dropped files take the nearest slots in the order they were dragged", async (t) => {
	const { fixture, drop } = await drop_fixture(t)
	const [a, z] = [desktop_entry("a"), desktop_entry("z")]
	await drop({ created_paths: [z.path, a.path], failures: [] }, 9, [a, file, z])
	assert.equal(fixture.grid().positions[z.path], 9)
	assert.notEqual(fixture.grid().positions[a.path], 9)
})

test("a drop that brings a row back never shares a slot with a hidden icon", async (t) => {
	const { fixture: probe } = await drop_fixture(t)
	const total = slot_total(probe.grid().metrics)
	const { columns } = probe.grid().metrics
	const fill = Array.from({ length: total }, (_, index) =>
		desktop_entry(`f${String(index).padStart(3, "0")}`),
	)
	const { fixture } = await drop_fixture(t, [...fill, file])
	const hidden = total + columns - 1
	fixture.desktop.move_desktop_files({
		to: "monitor:screen",
		paths: [path],
		slot: hidden,
	})
	const before = fixture.grid().positions
	assert.equal(before[path], hidden)

	const kept = fill.slice(1)
	fixture.operations.remove_desktop_entries = async () => ({
		removed_paths: [fill[0].path],
		failures: [],
	})
	const removed = fixture.desktop.remove_desktop_files([fill[0].path])
	await fixture.settle()
	await fixture.scan([...kept, file], 1)
	await removed

	const added = desktop_entry("zz")
	const finish = async () => ({ created_paths: [added.path], failures: [] })
	fixture.operations.transfer_desktop_files = finish
	const { metrics } = fixture.grid()
	const target = total - 1
	const imported = fixture.desktop.import_files_to_desktop({
		paths: ["/src/zz"],
		to: "monitor:screen",
		operation: "copy",
		point: {
			x: metrics.offset_x + (columns - 0.5) * metrics.cell_width,
			y: metrics.offset_y + (total / columns - 0.5) * metrics.cell_height,
		},
	})
	await fixture.settle()
	await fixture.scan([...kept, file, added], 2)
	await imported
	const after = fixture.grid().positions
	for (const item of [...kept, file])
		assert.equal(after[item.path], before[item.path])

	const taken = new Set([...kept, file].map((item) => before[item.path]))
	const distance = (slot: number) =>
		Math.hypot(
			((slot % columns) - (target % columns)) * metrics.cell_width,
			(Math.floor(slot / columns) - Math.floor(target / columns)) *
				metrics.cell_height,
		)
	const nearest = Array.from({ length: total + columns }, (_, slot) => slot)
		.filter((slot) => !taken.has(slot))
		.sort((a, b) => distance(a) - distance(b) || a - b)[0]
	assert.equal(after[added.path], nearest)
})

test("a display change during a long copy keeps an earlier drop's place", async (t) => {
	const { fixture, at } = await drop_fixture(t)
	const added = desktop_entry("added")
	const finishes: ((result: unknown) => void)[] = []
	fixture.operations.transfer_desktop_files = () =>
		new Promise((resolve) => finishes.push(resolve))
	const start = (point?: { x: number; y: number }) =>
		fixture.desktop.import_files_to_desktop({
			paths: ["/src/added"],
			to: "monitor:screen",
			operation: "copy",
			point,
		})
	const transfers = [start(), start(at(9))]
	finishes[1]({ created_paths: [added.path], failures: [] })
	await fixture.settle()
	fixture.resize(4, "monitor:other")
	finishes[0]({ created_paths: [], failures: [] })
	await fixture.settle()
	await fixture.scan([file, added], 1)
	await Promise.all(transfers)
	assert.equal(fixture.grid().positions[added.path], 9)
})

test("dragging onto an icon from a hidden row still swaps the two", async (t) => {
	const other = desktop_entry("other")
	const { fixture } = await drop_fixture(t, [file, other])
	const to = "monitor:screen"
	const last = slot_total(fixture.grid().metrics) - 1
	fixture.desktop.move_desktop_files({ to, paths: [path], slot: last })
	fixture.desktop.move_desktop_files({ to, paths: [other.path], slot: 5 })
	fixture.resize_monitor(400, 600)
	const shown = fixture.grid().positions[path]
	fixture.desktop.move_desktop_files({ to, paths: [other.path], slot: shown })
	assert.equal(fixture.grid().positions[other.path], shown)
	assert.equal(fixture.grid().positions[path], 5)
})

test("imports place created and conflicting files on the target monitor, then rescan once", async (t) => {
	const fixture = await desktop_fixture(t)
	await fixture.scan([])
	let finish_transfer
	fixture.operations.transfer_desktop_files = () =>
		new Promise((resolve) => {
			finish_transfer = resolve
		})

	let imported
	await fixture.capture(async () => {
		imported = fixture.desktop.import_files_to_desktop({
			paths: ["/src/x", "/src/y"],
			to: "monitor:side",
			operation: "copy",
		})
		fixture.refresh()
		assert.equal(fixture.scans(), 1)

		finish_transfer({
			created_paths: [`${desktop_directory}/x`],
			failures: [
				{
					path: "/src/y",
					error: "exists",
					destination: `${desktop_directory}/y`,
				},
				{ path: "/src/z", error: "gone" },
			],
		})
		await fixture.settle()
	})
	assert.deepEqual(fixture.calls.at(-1), [
		"transfer_desktop_files",
		{ paths: ["/src/x", "/src/y"], operation: "copy" },
	])
	assert.equal(fixture.scans(), 2)
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(`${desktop_directory}/x`),
		"monitor:side",
	)
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(`${desktop_directory}/y`),
		"monitor:side",
	)
	assert.equal(
		fixture.errors().at(-1)![0],
		"desktop.import_files: Failed to import some desktop files",
	)

	await fixture.scan([], 1)
	assert.equal((await imported).created_paths.length, 1)
})

test("a delayed cancel preserves a newer cut and a local clipboard replacement clears it", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.operations.write_clipboard_file_payload = () => result.ok(undefined)
	fixture.operations.read_clipboard_file_payload = async () => ({
		operation: "cut",
		paths: ["/a"],
	})
	fixture.desktop.cut_desktop_files(["/a"])
	const cancel = fixture.desktop.cancel_desktop_cut()
	fixture.desktop.cut_desktop_files(["/b"])
	await cancel
	assert.deepEqual(fixture.desktop.desktop_clipboard.peek().paths, ["/b"])

	fixture.clipboard.changed()
	assert.equal(fixture.desktop.desktop_clipboard.peek(), null)
})

test("a rejected in-place MOVE drop preserves the icon, but cut and paste reassign it", async (t) => {
	const fixture = await desktop_fixture(t)
	await fixture.scan([file])
	fixture.operations.transfer_desktop_files = async () => ({
		created_paths: [],
		failures: [],
	})

	const moved = fixture.desktop.import_files_to_desktop({
		paths: [file.path],
		to: "other",
		operation: "move",
	})
	await fixture.settle()
	await fixture.scan([file], 1)
	assert.deepEqual((await moved).created_paths, [])
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(file.path),
		"monitor:screen",
	)
	assert.equal(fixture.grid().positions[file.path], 17)

	fixture.operations.read_clipboard_file_payload = async () => ({
		operation: "cut",
		paths: [file.path],
	})
	const pasted = fixture.desktop.paste_desktop_files("other")
	await fixture.settle()
	await fixture.scan([file], 2)
	await pasted
	assert.deepEqual(fixture.calls.at(-1), [
		"transfer_desktop_files",
		{ paths: [file.path], operation: "move" },
	])
	assert.equal(fixture.desktop.monitor_of_desktop_path(file.path), "other")
})

test("cut, paste and cancel keep the system clipboard in sync only while it is unchanged", async (t) => {
	const fixture = await desktop_fixture(t)
	await fixture.scan([])
	const payloads: unknown[] = []
	fixture.operations.write_clipboard_file_payload = ({ operation, paths }) => {
		payloads.push([operation, paths])
		return result.ok(undefined)
	}
	fixture.operations.clear_clipboard_file_payload = () => {
		payloads.push(["clear"])
		return result.ok(undefined)
	}
	fixture.operations.read_clipboard_file_payload = async () => ({
		operation: "cut",
		paths: ["/src/a"],
	})
	fixture.operations.transfer_desktop_files = async () => ({
		created_paths: ["/mock/Desktop/a"],
		failures: [],
	})

	fixture.desktop.copy_desktop_files(["", ""])
	assert.deepEqual(payloads, [])

	fixture.desktop.cut_desktop_files(["/src/a", "/src/a", ""])
	assert.deepEqual(payloads, [["cut", ["/src/a"]]])
	assert.deepEqual(fixture.desktop.desktop_clipboard.peek(), {
		operation: "cut",
		paths: ["/src/a"],
	})

	const pasted = fixture.desktop.paste_desktop_files(" ")
	await fixture.settle()
	await fixture.scan([desktop_entry("a")], 1)
	await pasted
	assert.deepEqual(fixture.calls.at(-2), [
		"transfer_desktop_files",
		{ paths: ["/src/a"], operation: "move" },
	])
	assert.deepEqual(payloads.at(-1), ["clear"])
	assert.equal(fixture.desktop.desktop_clipboard.peek(), null)

	fixture.desktop.cut_desktop_files(["/src/a"])
	fixture.clipboard.local = false
	await fixture.desktop.cancel_desktop_cut()
	assert.deepEqual(payloads.at(-1), ["cut", ["/src/a"]])
	assert.equal(fixture.desktop.desktop_clipboard.peek(), null)

	fixture.clipboard.local = true
	fixture.desktop.cut_desktop_files(["/src/a"])
	await fixture.desktop.cancel_desktop_cut()
	assert.deepEqual(payloads.at(-1), ["clear"])
	assert.equal(fixture.desktop.desktop_clipboard.peek(), null)

	fixture.desktop.copy_desktop_files(["/src/a"])
	fixture.operations.read_clipboard_file_payload = async () => ({
		operation: "copy",
		paths: ["/src/a"],
	})
	await fixture.desktop.cancel_desktop_cut()
	assert.deepEqual(fixture.desktop.desktop_clipboard.peek(), {
		operation: "copy",
		paths: ["/src/a"],
	})

	fixture.desktop.cut_desktop_files(["/src/b"])
	fixture.operations.read_clipboard_file_payload = async () => ({
		operation: "cut",
		paths: ["/src/a"],
	})
	await fixture.desktop.cancel_desktop_cut()
	assert.deepEqual(payloads.at(-1), ["cut", ["/src/b"]])

	fixture.desktop.cut_desktop_files(["/src/a"])
	const before = payloads.length
	fixture.operations.read_clipboard_file_payload = async () => {
		fixture.clipboard.content = "other"
		return { operation: "cut", paths: ["/src/a"] }
	}
	await fixture.desktop.cancel_desktop_cut()
	assert.equal(payloads.length, before)
	assert.equal(fixture.desktop.desktop_clipboard.peek(), null)
})

test("resizing while Desktop is missing preserves saved positions", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.resize(4)
	await fixture.scan([file])
	fixture.existing.delete(desktop_directory)
	fixture.refresh()
	fixture.resize(5)
	fixture.flush()
	assert.equal(fixture.layout().placements[file.path].slot, 17)
})

test("a missing desktop is watched through its nearest existing parent until it appears", async (t) => {
	const fixture = await desktop_fixture(t, { existing_paths: ["/", "/mock"] })
	assert.deepEqual(
		fixture.monitors.map(({ path, flags }) => [path, flags]),
		[["/mock", 0]],
	)

	fixture.monitors[0].changed()
	assert.equal(fixture.monitors.length, 1)

	fixture.existing.add(desktop_directory)
	fixture.monitors[0].changed()
	assert.equal(fixture.monitors[0].cancelled, true)
	assert.deepEqual(
		fixture.monitors.map(({ path, flags }) => [path, flags]),
		[
			["/mock", 0],
			[desktop_directory, 8],
		],
	)
	assert.equal(fixture.scans(), 2)

	await fixture.scan([file], 1)
	fixture.monitors[1].changed()
	fixture.flush_refresh()
	assert.equal(fixture.scans(), 3)

	fixture.existing.delete(desktop_directory)
	fixture.monitors[1].changed()
	assert.equal(fixture.monitors[1].cancelled, true)
	assert.deepEqual(fixture.grid().files, [])
	assert.equal(fixture.monitors.at(-1)!.path, "/mock")

	await fixture.scan([file], 2)
	assert.deepEqual(fixture.grid().files, [])
})

test("a parent watch moves closer when an intermediate directory appears", async (t) => {
	const fixture = await desktop_fixture(t, { existing_paths: ["/"] })
	assert.equal(fixture.monitors[0].path, "/")
	fixture.monitors[0].changed()
	assert.equal(fixture.monitors.length, 1)

	fixture.existing.add("/mock")
	fixture.monitors[0].changed()
	assert.equal(fixture.monitors[0].cancelled, true)
	assert.equal(fixture.monitors[1].path, "/mock")
})

test("a client opened under the cursor on the active desktop takes focus", async (t) => {
	const fixture = await desktop_fixture(t)
	const tree = fixture.window()
	const window = tree
	window.is_active = false
	const client = { x: 100, y: 50, width: 200, height: 100 }
	const at = (x: number, y: number) => {
		fixture.hyprland.cursorPosition = { x, y }
		fixture.client_added(client)
		fixture.flush_idle()
	}

	at(150, 60)
	assert.deepEqual(fixture.focused, [])

	window.is_active = true
	for (const [x, y] of [
		[99, 60],
		[300, 60],
		[150, 49],
		[150, 150],
	])
		at(x, y)
	assert.deepEqual(fixture.focused, [])

	at(100, 50)
	at(299, 149)
	assert.deepEqual(fixture.focused, [client, client])
})

test("column counts are only kept for monitors that own desktop files", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.window()
	await fixture.scan([file])
	fixture.resize(5)
	fixture.resize(6, "monitor:headless-7")
	fixture.flush()
	assert.deepEqual(fixture.layout().columns, { "monitor:screen": 5 })
})

const external = emitter({
	fields: {
		geometry: { x: 400, y: 0, width: 800, height: 900 },
		connector: "external" as string | null,
		get_geometry() {
			return this.geometry
		},
		get_connector() {
			return this.connector
		},
	},
})

test("disposing desktop windows projects orphaned files and drops stale grid metrics", async (t) => {
	const fixture = await desktop_fixture(t)
	const [screen] = fixture.app.get_monitors()
	fixture.app.get_monitors = () => [screen, external]
	const first = fixture.window()
	const second = fixture.window(external)
	await fixture.scan([file])
	assert.deepEqual(fixture.grid("monitor:external").files, [])

	first.dispose()
	assert.equal(fixture.grid().metrics, null)
	assert.deepEqual(fixture.grid("monitor:external").files, [file])

	second.dispose()
	assert.equal(fixture.grid("monitor:external").metrics, null)
	assert.deepEqual(
		[...fixture.app.listeners.values()].map((listener) => listener.event),
		["shutdown"],
	)
})

test("monitor order notifications move projected files to the new primary", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.leading_monitors.push(external)
	fixture.window(external)
	fixture.window()
	await fixture.scan([file])
	fixture.resize(2, "monitor:gone")
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [path],
		slot: 0,
	})
	assert.deepEqual(fixture.grid("monitor:external").files, [file])
	assert.deepEqual(fixture.grid().files, [])

	const reordered = fixture.app.get_monitors().reverse()
	fixture.app.get_monitors = () => reordered
	fixture.app.emit("notify::monitors")
	assert.deepEqual(fixture.grid().files, [file])
	assert.deepEqual(fixture.grid("monitor:external").files, [])
})

test("an unconfigured desktop window keeps its monitor listener after the last configured window closes", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.leading_monitors.push(external)
	const first = fixture.window(external)
	fixture.resize_monitor(0, 0)
	const second = fixture.window()
	first.dispose()
	const monitor_listeners = () =>
		[...fixture.app.listeners.values()].filter(
			(listener) => listener.event === "notify::monitors",
		).length
	assert.equal(monitor_listeners(), 1)

	fixture.resize_monitor(400, 900)
	assert.notEqual(fixture.grid().metrics, null)
	const third = fixture.window(external)
	await fixture.scan([file])
	fixture.resize(2, "monitor:gone")
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [path],
		slot: 0,
	})
	assert.deepEqual(fixture.grid("monitor:external").files, [file])
	assert.deepEqual(fixture.grid().files, [])

	const [external_monitor, screen] = fixture.app.get_monitors()
	fixture.app.get_monitors = () => [screen, external_monitor]
	fixture.app.emit("notify::monitors")
	assert.deepEqual(fixture.grid().files, [file])
	assert.deepEqual(fixture.grid("monitor:external").files, [])

	third.dispose()
	second.dispose()
	assert.equal(fixture.grid().metrics, null)
	assert.equal(monitor_listeners(), 0)
})

test("a monitor that appears before it is configured owns nothing and reports itself once it settles", async (t) => {
	const fixture = await desktop_fixture(t)
	const fresh = desktop_entry("fresh")
	const stray = desktop_entry("stray")
	fixture.set_connector(null)
	fixture.resize_monitor(0, 0)
	fixture.window()
	await fixture.scan([file, fresh, stray])
	assert.equal(fixture.desktop.monitor_of_desktop_path(fresh.path), null)
	assert.equal(fixture.grid("").metrics, null)

	fixture.resize(2, "monitor:gone")
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [stray.path],
		slot: 0,
	})
	fixture.resize_monitor(400, 900)
	assert.equal(fixture.desktop.monitor_of_desktop_path(fresh.path), null)
	assert.equal(fixture.grid("").metrics, null)
	fixture.set_connector("screen")
	assert.equal(
		fixture.desktop.monitor_of_desktop_path(fresh.path),
		"monitor:screen",
	)
	await fixture.desktop.flush_layout()
	assert.deepEqual(fixture.layout().placements, {
		[path]: { monitor: "monitor:screen", slot: 17 },
		[fresh.path]: { monitor: "monitor:screen", slot: 0 },
		[stray.path]: { monitor: "monitor:gone", slot: 0 },
	})
	assert.deepEqual(
		fixture
			.grid()
			.files.map((item) => item.name)
			.sort(),
		["fresh", "keep", "stray"],
	)

	fixture.leading_monitors.push(external)
	fixture.window(external)
	assert.deepEqual(fixture.grid().files, [file, fresh])
	assert.deepEqual(fixture.grid("monitor:external").files, [stray])
})

test("a connector that arrives before the geometry does not resize the grid", async (t) => {
	const fixture = await desktop_fixture(t)
	fixture.set_connector(null)
	fixture.resize_monitor(0, 0)
	fixture.window()
	await fixture.scan([file])
	const saves = fixture.saves()
	fixture.set_connector("screen")
	assert.equal(fixture.grid().metrics, null)
	assert.equal(fixture.saves(), saves)

	fixture.resize_monitor(400, 900)
	assert.notEqual(fixture.grid().metrics, null)
})

test("an unconfigured monitor listed first does not displace the primary monitor", async (t) => {
	const fixture = await desktop_fixture(t)
	const stray = desktop_entry("stray")
	fixture.leading_monitors.push(
		emitter({
			fields: {
				geometry: { x: 0, y: 0, width: 0, height: 0 },
				connector: null,
				get_geometry() {
					return this.geometry
				},
				get_connector() {
					return this.connector
				},
			},
		}),
	)
	fixture.window()
	await fixture.scan([file, stray])
	fixture.resize(2, "monitor:gone")
	fixture.desktop.move_desktop_files({
		to: "monitor:gone",
		paths: [stray.path],
		slot: 0,
	})
	assert.deepEqual(
		fixture
			.grid()
			.files.map((item) => item.name)
			.sort(),
		["keep", "stray"],
	)
})
