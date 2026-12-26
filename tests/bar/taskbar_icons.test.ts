import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import {
	capture_log,
	create_jsx,
	emitter,
	gnim,
	load_style_metrics,
	make,
	mount,
	nodes,
	tick,
} from "../helpers.ts"

const path = "/home/tws/Software/Music/Prefix/icons/FL Studio 21.png"

function app(entry, name, wm_class, icon) {
	return {
		get_entry: () => entry,
		get_name: () => name,
		get_wm_class: () => wm_class,
		get_executable: () => "bottles-cli run -p 'FL Studio 21'",
		get_icon_name: () => icon,
	}
}

let next_address = 1

function client(class_name, initial_class, title, initial_title = "") {
	return emitter({
		fields: {
			class: class_name,
			initialClass: initial_class,
			title,
			initialTitle: initial_title,
			address: `0x${next_address++}`,
		},
	})
}

const ags = gnim

const gtk = {
	Astal: {
		WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
	},
	Gdk: { BUTTON_PRIMARY: 1, BUTTON_SECONDARY: 3, BUTTON_MIDDLE: 2 },
	Gtk: {
		Align: { CENTER: 1, START: 2 },
		Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
		ContentFit: { CONTAIN: 0 },
		Picture: "picture",
		Separator: "separator",
		GestureClick: "gesture",
	},
}

async function taskbar_icons_fixture(t) {
	const fl = app(
		"Music--FL Studio 21--1734389237.668505.desktop",
		"FL Studio 21",
		"FL Studio 21",
		path,
	)
	const editor = app("editor.desktop", "Editor", "Editor", "editor-symbolic")
	const catalog = emitter({ fields: { list: [fl, editor], favorites: [fl] } })
	const settings = emitter({
		fields: {
			favorites: "dock",
			mode: "autohide",
			position: "bottom-center",
			taskbar: "dock",
		},
	})

	const [trash, set_trash] = gnim.createState(false)
	const trash_watchers = { acquired: 0, released: 0 }
	const has_items = gnim.createExternal(false, () => {
		trash_watchers.acquired++
		return () => trash_watchers.released++
	})

	const running: ReturnType<typeof client>[] = []
	const [running_clients] = gnim.createState(running)
	const texture_paths: [unknown, unknown][] = []
	const focused = emitter({
		fields: { client: null as ReturnType<typeof client> | null },
	})
	const focus_calls: unknown[] = []
	const actions: unknown[] = []
	const launches: unknown[] = []
	let launch_result: unknown = result.ok(undefined)

	const ui = await load_module("lib/gtk.ts", {
		ags,
		"ags/gtk4": gtk,
		"gi://Pango": { default: {} },
	})

	const application_icon = await load_module(
		"widget/shared/ApplicationIcon.tsx",
		{
			ags,
			"ags/gtk4": gtk,
			"ags/gtk4/jsx-runtime": create_jsx(),
			"$lib/textures": {
				decode_size: (size: number) =>
					[32, 64, 128, 256, 512].find((step) => step >= size) ?? 512,
				create_texture_accessor: (icon, size) => {
					texture_paths.push([icon, size])
					return gnim.createComputed(() => icon)
				},
			},
			"$lib/gtk": ui,
		},
	)

	const apps = await load_module("lib/app_matching.ts", {
		ags,
		"gi://GLib": { default: {} },
	})

	const imports = {
		ags,
		"ags/gtk4": gtk,
		"ags/gtk4/jsx-runtime": create_jsx(),
		"style/runtime_css": await load_style_metrics(),
		"$lib/app_matching": apps,
		"$lib/app_launch": {
			launch_app: async (target) => {
				launches.push(target)
				return launch_result
			},
		},
		"$lib/windowing": {
			close_client: (target) => actions.push(["close", target]),
			create_window_client_list: () => running_clients,
			create_client_title_accessor: (value) =>
				gnim.createBinding(value, "title"),
			focused_window_client: gnim.createBinding(focused, "client"),
			focus_client: (target) => focus_calls.push(target),
			focus_client_and_toggle_fullscreen: (target) =>
				actions.push(["secondary", target]),
		},
		"$shell/options": {
			shows_favorites: (location: string, surface: string) =>
				location === surface || location === "both",
			default: {
				bar: { taskbar: { exclusive: gnim.createComputed(() => false) } },
				favorites: { location: gnim.createBinding(settings, "favorites") },
				dock: {
					trash,
					mode: gnim.createBinding(settings, "mode"),
					position: gnim.createBinding(settings, "position"),
					scale: gnim.createComputed(() => 1),
				},
				taskbar: { location: gnim.createBinding(settings, "taskbar") },
			},
			scale_factor: (scale) => (scale ? scale() : 1),
		},
		"$service/application_catalog": { applications: catalog },
		"$lib/time": { timeout: (_ms, callback) => callback() },
		"widget/shared/ApplicationIcon": application_icon,
		"./trash": { has_items, open_trash: () => {} },
	}

	const bar = await load_module(
		"widget/Bar/components/Buttons/WindowList.tsx",
		imports,
	)

	const dock = await load_module(
		"widget/Dock/components/dock_items.tsx",
		imports,
	)
	const dock_items = dock.create_dock_items()
	const mounted: (() => void)[] = []
	t.after(() => {
		for (const dispose of mounted) dispose()
	})

	function keep(root) {
		mounted.push(root.dispose)
		return root
	}

	return {
		fl,
		editor,
		catalog,
		settings,
		set_trash,
		trash_watchers,
		imports,
		running,
		texture_paths,
		focused,
		focus_calls,
		actions,
		launches,
		set_launch_result: (value) => {
			launch_result = value
		},
		dock,
		dock_items,
		render_bar: () => keep(mount(() => bar.WindowList())),
		mount_dock: () =>
			keep(
				mount(() =>
					gnim.For({
						each: dock_items,
						children: (item) =>
							dock.render_dock_item(
								item,
								"bottom",
								gnim.createComputed(() => 64),
							),
					}),
				),
			),
		render_dock: (side = "bottom") => {
			const items = dock_items()
			const rendered = keep(
				mount(() =>
					items.map((item) =>
						dock.render_dock_item(
							item,
							side,
							gnim.createComputed(() => 64),
						),
					),
				),
			)
			return {
				items,
				trees: rendered.tree,
				dispose: rendered.dispose,
			}
		},
	}
}

test("bar and dock render the catalog's absolute FL icon through the same picture loader", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.running.push(client("fl64.exe", "FL Studio 21", "Project.flp"))
	const bar = fixture.render_bar()
	const dock = fixture.render_dock()
	assert.equal(nodes(bar.tree, "picture")[0].props.paintable(), path)
	assert.equal(nodes(dock.trees, "picture")[0].props.paintable(), path)
	assert.deepEqual(
		fixture.texture_paths.map(([icon, size]) => [icon, size]),
		[
			[path, 32],
			[path, 64],
		],
	)
	assert.equal(dock.items.length, 1)
	assert.equal(dock.items[0].kind, "group")
	bar.dispose()
	dock.dispose()
})

test("symbolic icons use theme images; catalog reload and client metadata update both taskbars", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.catalog.favorites = []
	const window = client("Editor", "", "Editor")
	fixture.running.push(window)
	const bar = fixture.render_bar()
	const dock = fixture.mount_dock()
	assert.equal(nodes(bar.tree, "image")[0].props.iconName, "editor-symbolic")
	assert.equal(nodes(dock.tree, "image")[0].props.iconName, "editor-symbolic")
	assert.equal(fixture.texture_paths.length, 0)

	window.class = "fl64.exe"
	window.initialClass = ""
	window.title = "FL Studio 21 - Project.flp"
	window.emit("notify::class")
	window.emit("notify::title")
	assert.equal(nodes(bar.tree, "picture")[0].paintable, path)
	assert.equal(nodes(dock.tree, "picture")[0].paintable, path)

	fixture.catalog.list = [fixture.editor]
	fixture.catalog.favorites = []
	fixture.catalog.emit("notify::list")
	assert.equal(nodes(bar.tree, "image")[0].props.iconName, "fl64.exe")
	assert.equal(nodes(dock.tree, "image")[0].props.iconName, "fl64.exe")

	window.initialClass = "Editor"
	window.emit("notify::initial-class")
	assert.equal(nodes(bar.tree, "image")[0].props.iconName, "editor-symbolic")
	assert.equal(nodes(dock.tree, "image")[0].props.iconName, "editor-symbolic")

	window.class = ""
	window.initialClass = ""
	window.title = "Untitled"
	window.emit("notify::class")
	window.emit("notify::initial-class")
	window.emit("notify::title")
	assert.equal(nodes(bar.tree, "image")[0].props.iconName, "image-missing")
	assert.equal(nodes(dock.tree, "image")[0].props.iconName, "image-missing")
	bar.dispose()
	dock.dispose()
})

test("classless clients resolving to the same desktop ID share a favorite group", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.running.push(
		client("", "FL Studio 21", "Project 1"),
		client("", "", "FL Studio 21 - Project 2"),
	)
	const { items, trees } = fixture.render_dock()
	assert.equal(items.length, 1)
	assert.equal(items[0].kind, "group")
	assert.equal(items[0].clients.length, 2)
	assert.equal(nodes(trees, "picture")[0].props.paintable(), path)
})

test("mixed classless groups retain a generic icon and separate favorites regardless of order", async (t) => {
	const cases = [
		["fl", "editor", "fl"],
		["editor", "fl", "fl"],
		["fl", "unknown", "fl"],
		["unknown", "fl", "fl"],
	]
	for (const order of cases) {
		const fixture = await taskbar_icons_fixture(t)
		fixture.catalog.favorites = [fixture.fl, fixture.editor]
		const clients = {
			fl: client("", "FL Studio 21", "Project"),
			editor: client("", "Editor", "Document"),
			unknown: client("", "", "Untitled"),
		}
		fixture.running.push(clients[order[0]], clients[order[1]])
		for (const count of [2, 3]) {
			if (count === 3)
				fixture.running.push(client("", "FL Studio 21", "Another project"))
			const { items, trees } = fixture.render_dock()
			const group_index = items.findIndex((item) => item.kind === "group")
			assert.equal(items.length, 3, `${order} after ${count} clients`)
			assert.equal(items[group_index].clients.length, count)
			assert.equal(items[group_index].icon, undefined)
			assert.equal(
				nodes(trees[group_index], "image")[0].props.iconName,
				"image-missing",
			)
			assert.deepEqual(
				items
					.filter((item) => item.kind === "favorite")
					.map((item) => item.app.get_entry()),
				[fixture.fl.get_entry(), fixture.editor.get_entry()],
			)
		}
	}
})

test("unchanged dock items keep their identity across evaluations", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.catalog.favorites = [fixture.editor]
	fixture.set_trash(true)
	const window = client("fl64.exe", "FL Studio 21", "Project")
	fixture.running.push(window)
	const first = fixture.dock_items()
	assert.deepEqual(
		first.map((item) => item.kind),
		["favorite", "group", "separator", "trash"],
	)

	const second = fixture.dock_items()
	for (const [index, item] of second.entries())
		assert.equal(item, first[index], `item ${index}`)

	fixture.running.push(client("fl64.exe", "FL Studio 21", "Second"))
	const third = fixture.dock_items()
	assert.equal(third[0], first[0])
	assert.notEqual(third[1], first[1])
	assert.equal(third[1].clients.length, 2)
	assert.equal(third[2], first[2])
	assert.equal(third[3], first[3])

	fixture.running.pop()
	const shrunk = fixture.dock_items()
	assert.notEqual(shrunk[1], third[1])
	assert.equal(shrunk[1].clients.length, 1)

	fixture.catalog.favorites = [fixture.fl]
	const fourth = fixture.dock_items()
	assert.deepEqual(
		fourth.map((item) => item.kind),
		["group", "separator", "trash"],
	)
	assert.notEqual(fourth[0], third[1])

	fixture.running.length = 0
	fixture.catalog.favorites = [fixture.editor]
	const editor_favorite = fixture.dock_items()[0]
	fixture.catalog.favorites = [fixture.fl]
	const fl_favorite = fixture.dock_items()[0]
	assert.equal(fl_favorite.kind, "favorite")
	assert.notEqual(fl_favorite, editor_favorite)
	assert.equal(fl_favorite.app, fixture.fl)
})

test("trash appends a separator only after other items", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.catalog.favorites = []
	fixture.set_trash(true)
	assert.deepEqual(
		fixture.dock_items().map((item) => item.kind),
		["trash"],
	)

	fixture.catalog.favorites = [fixture.editor]
	assert.deepEqual(
		fixture.dock_items().map((item) => item.kind),
		["favorite", "separator", "trash"],
	)

	const left = fixture.render_dock("left").trees
	assert.equal(left[1].type, "separator")
	assert.equal(left[1].props.orientation, 0)

	const bottom = fixture.render_dock("bottom").trees
	assert.equal(bottom[1].props.orientation, 1)
	assert.equal(bottom[1].props.heightRequest(), 64)
})

test("favorites stay out of the dock unless their location includes it", async (t) => {
	for (const [location, kinds] of [
		["bar", ["group"]],
		["both", ["group", "favorite"]],
		["dock", ["group", "favorite"]],
	] as const) {
		const fixture = await taskbar_icons_fixture(t)
		fixture.catalog.favorites = [fixture.fl, fixture.editor]
		fixture.settings.favorites = location
		fixture.running.push(client("fl64.exe", "FL Studio 21", "Project"))
		assert.deepEqual(
			fixture.dock_items().map((item) => item.kind),
			kinds,
			location,
		)
	}
})

test("grouped icon cycles focus and draws up to three dots on the dock side", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.catalog.favorites = []
	const windows = [
		client("Editor", "", "One"),
		client("Editor", "", "Two"),
		client("Editor", "", "Three"),
		client("Editor", "", "Four"),
	]
	fixture.running.push(...windows)
	const [bottom] = fixture.render_dock("bottom").trees
	assert.equal(bottom.props.class, "dock-icon dock-horizontal")
	assert.equal(bottom.children[0].type, "button")

	const dots = bottom.children[1]
	assert.equal(dots.props.class, "window-dots")
	assert.equal(dots.props.orientation, 0)
	assert.equal(dots.children.length, 3)
	assert.equal(dots.children[0].class, "window-dot")
	assert.equal(bottom.children[0].props.tooltipText, "Editor (4 windows)")

	const [left] = fixture.render_dock("left").trees
	assert.equal(left.props.class, "dock-icon dock-vertical")
	assert.equal(left.children[0].props.class, "window-dots")
	assert.equal(left.children[0].props.orientation, 1)
	assert.equal(left.children[1].type, "button")

	const gesture = nodes(bottom, "gesture")[0]
	let resets = 0
	const press = (button = 1) =>
		gesture.props.onPressed({
			get_current_button: () => button,
			reset() {
				resets++
			},
		})
	press()
	fixture.focused.client = windows[1]
	fixture.focused.emit("notify::client")
	assert.equal(dots.children[0].class, "window-dot focused")

	press()
	fixture.focused.client = windows[3]
	press()
	fixture.focused.client = client("Other", "", "Elsewhere")
	press()
	press(3)
	press(9)
	assert.deepEqual(fixture.actions, [["secondary", windows[0]]])

	press(2)
	assert.deepEqual(
		fixture.actions.slice(1),
		windows.map((window) => ["close", window]),
	)
	assert.equal(resets, 7)
	assert.deepEqual(fixture.focus_calls, [
		windows[0],
		windows[2],
		windows[0],
		windows[0],
	])
})

test("favorite launch failures are logged without blocking the click", async (t) => {
	const errors: unknown[][] = []
	const fixture = await taskbar_icons_fixture(t)
	t.mock.method(console, "error", capture_log(errors))
	fixture.catalog.favorites = [fixture.editor]
	const failure = new Error("launch failed")
	fixture.set_launch_result(result.err(failure))
	const [tree] = fixture.render_dock().trees
	const button = tree.children[0]
	assert.equal(button.props.tooltipText, "Editor")

	button.props.onClicked()
	await tick()
	assert.deepEqual(fixture.launches, [fixture.editor])
	assert.deepEqual(errors, [["dock: Could not launch application", failure]])
})

async function dock_window_fixture(t, { mapped = false } = {}) {
	const followed: string[] = []
	const fixture = await taskbar_icons_fixture(t)
	fixture.catalog.favorites = [fixture.editor]
	const released: unknown[] = []
	const windows: Record<string, any> = {}
	const hide = { pending: null as null | (() => void) }
	const regions: unknown[] = []
	const frame_clock = emitter()

	function surface(type, props) {
		const node = emitter({ fields: make(type, props) })
		Object.assign(node, {
			controllers: [] as any[],
			add_controller(controller) {
				this.controllers.push(controller)
			},
			get_surface: () =>
				mapped
					? { set_input_region: (region) => regions.push(region.rects) }
					: null,
			get_mapped: () => mapped,
			get_frame_clock: () => {
				followed.push(props.name)
				return mapped ? frame_clock : null
			},
			get_visible: () => node.visible ?? props.visible(),
		})
		windows[props.name] = node
		return node
	}

	class EventControllerMotion {
		handlers: Record<string, () => void> = {}

		connect(signal, handler) {
			this.handlers[signal] = handler
		}
	}

	const dock_index = await load_module("widget/Dock/index.tsx", {
		...fixture.imports,
		ags,
		"ags/gtk4": {
			...gtk,
			Gtk: { ...gtk.Gtk, EventControllerMotion },
			Astal: {
				WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
				Layer: { TOP: 2 },
				Exclusivity: { EXCLUSIVE: 1, IGNORE: 2 },
				Keymode: { NONE: 0 },
			},
		},
		"ags/gtk4/jsx-runtime": create_jsx((type, props) => {
			if (type === "window") return surface(type, props)
			const node = make(type, props)
			if (type === "box") node.compute_bounds = () => [false, null]
			return node
		}),
		cairo: {
			default: {
				Region: class {
					rects: unknown[] = []

					unionRectangle(rect) {
						this.rects.push(rect)
					}
				},
			},
		},
		"$lib/time": {
			debounce: (_ms, fn) => ({
				call: () => {
					hide.pending = fn
				},
				cancel: () => {
					hide.pending = null
				},
			}),
		},
		"$lib/windowing": {
			...fixture.imports["$lib/windowing"],
			create_monitor_fullscreen: () => gnim.createComputed(() => false),
			schedule_monitor_window_release: (window) =>
				released.push(window.props.name),
		},
		"$lib/gtk": { input_surface_css: "background: rgba(0, 0, 0, 0.01);" },
		"widget/shared/PopupWindow": {
			PopupWindow: (props) => surface("popup-window", props),
		},
		"./components/dock_items": fixture.dock,
	})

	const root = mount(() =>
		dock_index.Dock.Window({
			gdkmonitor: emitter({
				fields: { geometry: { x: 0, y: 0, width: 1920, height: 1080 } },
			}),
		}),
	)
	t.after(root.dispose)
	const motion = (name) => windows[name].controllers[0].handlers
	return {
		...fixture,
		windows,
		motion,
		hide,
		released,
		regions,
		frame_clock,
		followed,
		cleanup: root.dispose,
	}
}

test("a mapped dock immediately starts following its frame clock", async (t) => {
	const fixture = await dock_window_fixture(t, { mapped: true })
	assert.ok(fixture.followed.includes("dock-bottom"))
	const dock = fixture.windows["dock-bottom"]
	assert.ok(
		[...fixture.frame_clock.listeners.values()].some(
			(listener) => listener.event === "after-paint",
		),
	)
	let box = { origin: { x: 10, y: 20 }, size: { width: 50, height: 60 } }
	dock.children[0].compute_bounds = () => [true, box]
	fixture.frame_clock.emit("after-paint")
	assert.deepEqual(fixture.regions.at(-1), [
		{ x: 10, y: 20, width: 50, height: 60 },
	])
	box = { origin: { x: 20, y: 20 }, size: { width: 50, height: 60 } }
	fixture.frame_clock.emit("after-paint")
	assert.deepEqual(fixture.regions.at(-1), [
		{ x: 20, y: 20, width: 50, height: 60 },
	])
	fixture.cleanup()
	assert.equal(fixture.frame_clock.listeners.size, 0)
})

test("dock surfaces follow the hover zones and hide after the last leave", async (t) => {
	const fixture = await dock_window_fixture(t)
	const dock = fixture.windows["dock-bottom"]
	const hotzone = fixture.windows["dock-hotzone-bottom"]
	assert.equal(dock.type, "popup-window")
	assert.equal(dock.props.layout, "bottom-center")
	assert.equal(dock.props.anchor, 2 | 4 | 8)
	assert.equal(fixture.windows["dock-left"].props.layout, "center-left")
	assert.equal(fixture.windows["dock-left"].props.anchor, 4 | 1 | 2)
	assert.equal(dock.children[0].props.class, "dock-container dock-horizontal")
	assert.equal(dock.props.heightRequest(), 94)
	assert.equal(dock.props.widthRequest, -1)
	assert.equal(hotzone.props.heightRequest(), 22)
	assert.equal(hotzone.props.visible(), true)
	assert.equal(fixture.windows["dock-hotzone-left"].props.visible(), false)
	assert.equal(dock.props.visible(), false)
	assert.equal(dock.props.exclusivity(), 2)

	fixture.motion("dock-hotzone-bottom").enter()
	assert.equal(dock.props.visible(), true)

	fixture.motion("dock-bottom").enter()
	fixture.motion("dock-hotzone-bottom").leave()
	assert.equal(fixture.hide.pending, null)

	fixture.motion("dock-bottom").leave()
	assert.notEqual(fixture.hide.pending, null)

	fixture.motion("dock-bottom").enter()
	assert.equal(fixture.hide.pending, null)

	fixture.motion("dock-bottom").leave()
	fixture.hide.pending!()
	assert.equal(dock.props.visible(), false)

	fixture.motion("dock-bottom").enter()
	fixture.hide.pending = null
	dock.get_visible = () => true
	dock.props.onNotifyVisible(dock)
	assert.equal(fixture.hide.pending, null)

	dock.get_visible = () => false
	dock.props.onNotifyVisible(dock)
	assert.notEqual(fixture.hide.pending, null)

	fixture.motion("dock-hotzone-bottom").enter()
	fixture.hide.pending = null
	hotzone.get_visible = () => false
	hotzone.props.onNotifyVisible(hotzone)
	assert.notEqual(fixture.hide.pending, null)

	fixture.settings.mode = "static"
	fixture.settings.emit("notify::mode")
	assert.equal(dock.props.exclusivity(), 1)
	assert.equal(dock.props.visible(), true)
	assert.equal(hotzone.props.visible(), false)

	fixture.settings.position = "center-left"
	fixture.settings.emit("notify::position")
	assert.equal(dock.props.visible(), false)
	assert.equal(fixture.windows["dock-left"].props.visible(), true)
	assert.equal(
		fixture.windows["dock-left"].children[0].props.class,
		"dock-container dock-vertical",
	)
	assert.equal(fixture.windows["dock-left"].props.widthRequest(), 94)
	assert.equal(fixture.windows["dock-left"].props.defaultWidth, 1)
	assert.equal(fixture.windows["dock-bottom"].props.defaultHeight, 1)
})

test("the dock only takes input on its visible box, refreshed after each painted frame", async (t) => {
	const fixture = await dock_window_fixture(t)
	const dock = fixture.windows["dock-bottom"]
	const regions: unknown[] = []
	const paints: (() => void)[] = []
	const disconnected: number[] = []
	const clock = {
		connect: (_signal: string, handler: () => void) => {
			paints.push(handler)
			return 3
		},
		disconnect: (id: number) => disconnected.push(id),
	}

	dock.get_surface = () => ({
		set_input_region: (region) => regions.push(region.rects),
	})
	dock.get_frame_clock = () => clock
	let box = { origin: { x: 700.4, y: 10 }, size: { width: 520.2, height: 84 } }
	dock.children[0].compute_bounds = () => [true, box]

	dock.emit("map")
	assert.deepEqual(regions, [[{ x: 700, y: 10, width: 521, height: 84 }]])
	dock.emit("map")
	assert.equal(paints.length, 1)
	assert.equal(regions.length, 2)

	paints[0]()
	assert.equal(regions.length, 2)

	box = { origin: { x: 660, y: 10 }, size: { width: 600, height: 84 } }
	paints[0]()
	assert.deepEqual(regions.at(-1), [{ x: 660, y: 10, width: 600, height: 84 }])

	fixture.cleanup()
	assert.deepEqual(disconnected, [3])
})

test("the dock holds a trash watcher only while the option is on and releases on cleanup", async (t) => {
	const fixture = await dock_window_fixture(t)
	assert.deepEqual(fixture.trash_watchers, { acquired: 0, released: 0 })

	fixture.set_trash(true)
	fixture.set_trash(true)
	assert.deepEqual(fixture.trash_watchers, { acquired: 1, released: 0 })

	fixture.set_trash(false)
	fixture.set_trash(false)
	assert.deepEqual(fixture.trash_watchers, { acquired: 1, released: 1 })

	fixture.set_trash(true)
	assert.deepEqual(fixture.trash_watchers, { acquired: 2, released: 1 })

	fixture.motion("dock-bottom").leave()
	assert.notEqual(fixture.hide.pending, null)
	fixture.cleanup()
	assert.deepEqual(fixture.trash_watchers, { acquired: 2, released: 2 })

	fixture.set_trash(false)
	assert.deepEqual(fixture.trash_watchers, { acquired: 2, released: 2 })
	assert.equal(fixture.hide.pending, null)
	assert.deepEqual(
		[...fixture.released].sort(),
		[
			"dock-hotzone-left",
			"dock-hotzone-bottom",
			"dock-left",
			"dock-bottom",
		].sort(),
	)
	assert.equal(new Set(fixture.released).size, 4)
})

test("retained single-window dock buttons track title changes and shifted groups", async (t) => {
	const fixture = await taskbar_icons_fixture(t)
	fixture.catalog.favorites = []
	const item = client("Editor", "", "Old")
	fixture.running.push(item)
	const { items, trees } = fixture.render_dock()
	const button = nodes(trees[0], "button")[0]
	assert.equal(button.tooltipText, "Old")

	item.title = "New"
	item.emit("notify::title")
	assert.equal(button.tooltipText, "New")

	fixture.running.unshift(client("Other", "", "First"))
	assert.equal(fixture.dock_items()[1], items[0])
})
