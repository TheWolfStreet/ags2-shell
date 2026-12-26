import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
	create_jsx,
	emitter,
	gnim,
	mount,
	flush_ticks as settle,
	nodes,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"
import * as geometry from "../../widget/Desktop/grid_geometry.ts"

const keys = {
	KEY_A: 65,
	KEY_C: 67,
	KEY_V: 86,
	KEY_X: 88,
	KEY_a: 97,
	KEY_c: 99,
	KEY_v: 118,
	KEY_x: 120,
	KEY_Delete: 1,
	KEY_Escape: 2,
	KEY_F2: 3,
	KEY_ISO_Left_Tab: 4,
	KEY_Return: 5,
	KEY_Shift_L: 6,
	KEY_Shift_R: 7,
	KEY_Tab: 8,
}

const control = 4
const shift = 1
const primary = 1
const secondary = 3

async function grid_fixture(t: TestContext) {
	const calls: unknown[][] = []
	const errors: unknown[][] = []

	const record =
		(name: string, value?: (...args: any[]) => unknown) =>
		(...args) => {
			calls.push([name, ...args])
			return value?.(...args)
		}
	let failure: unknown = null
	const settle_task = () =>
		failure ? Promise.reject(failure) : Promise.resolve()

	const [selected, set_selected] = gnim.createState([] as string[])
	const [rename_path, set_rename_path] = gnim.createState(null as string | null)
	const [enabled, set_enabled] = gnim.createState(true)
	const [grid, set_grid] = gnim.createState({
		id: "monitor:a",
		metrics: {
			cell_width: 10,
			cell_height: 10,
			rows: 2,
			columns: 3,
			offset_x: 0,
			offset_y: 0,
			padding_bottom: 5,
		},
		files: [{ path: "/d/one" }, { path: "/d/two" }, { path: "/d/three" }],
		positions: { "/d/one": 0, "/d/two": 1, "/d/three": 4 },
	})

	let now = 0
	const widget_maps: Map<string, unknown>[] = []
	class Widget {}
	const monitor = emitter({ fields: { geometry: { width: 300, height: 700 } } })
	const drag = {
		dragged_paths: gnim.createState(new Set<string>())[0],
		leave: record("leave"),
		attach_target: record("attach_target"),
	}

	const options = {
		desktop: { enabled },
	}
	const jsx = create_jsx((type) => {
		const widget: any = {
			type,
		}
		if (type === "Fixed")
			widget.move = (icon, x, y) => {
				icon.rectangle = { ...icon.rectangle, x, y }
			}
		if (type === "icon")
			widget.set_size_request = (width, height) => {
				widget.rectangle = { ...widget.rectangle, width, height }
			}

		return widget
	})

	const imports = {
		ags: gnim,
		"ags/gtk4": {
			Gdk: {
				...keys,
				BUTTON_PRIMARY: primary,
				BUTTON_SECONDARY: secondary,
				ModifierType: { CONTROL_MASK: control, SHIFT_MASK: shift },
			},
			Gtk: {
				Align: { FILL: 0, START: 1 },
				PolicyType: { NEVER: 2, AUTOMATIC: 1 },
				PickFlags: { DEFAULT: 0 },
				PropagationPhase: { CAPTURE: 1 },
				Widget,

				EventControllerKey: class {
					handlers = new Map()

					constructor(props) {
						calls.push(["key_controller", props])
					}

					connect(name, fn) {
						this.handlers.set(name, fn)
					}
				},
				EventControllerMotion: "EventControllerMotion",
				DropControllerMotion: "DropControllerMotion",
				GestureClick: "GestureClick",
				GestureDrag: "GestureDrag",
				ScrolledWindow: "ScrolledWindow",
				Fixed: "Fixed",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"gi://GLib": { default: { get_monotonic_time: () => now } },
		"$shell/options": { default: options },
		"$lib/gtk": { held: (state, mask) => (state & mask) !== 0 },
		"../grid_geometry": geometry,
		"../DragAndDrop": {
			DragLayer: (props) => jsx.jsx("DragLayer", props),
			create_desktop_drag_controller: (_grid, widgets) => {
				widget_maps.push(widgets)
				return {
					...drag,
					attach_source(widget, path) {
						widgets.set(path, widget)
						gnim.onCleanup(() => {
							if (widgets.get(path) === widget) widgets.delete(path)
						})
					},
				}
			},
		},
		"./Icon": {
			supports_preview: (file) =>
				Boolean(file.icon_file || file.content_type?.startsWith("image/")),
			DesktopIcon: (props) =>
				jsx.jsx("icon", {
					...props,
					$: (widget) => props.drag.attach_source(widget, props.file.path),
				}),
		},
		"./ContextMenu": {
			desktop_context_menu: {
				track_shift(key, held) {
					if (key !== keys.KEY_Shift_L && key !== keys.KEY_Shift_R) return false

					calls.push(["set_shift_held", held])
					return true
				},
				hide: record("hide"),
				show: record("show"),
				enter_desktop: record("enter_desktop"),
				leave_desktop: record("leave_desktop"),
			},
		},
		"../desktop_model": {
			desktop_interaction: {
				selected,
				select: (paths) => {
					calls.push(["select", paths])
					set_selected(paths)
				},
				redraw: record("redraw"),
				rename: {
					path: rename_path,
					cancel: record("rename.cancel"),
					commit: record("rename.commit"),
					begin: record("rename.begin"),
				},
			},
			remove_desktop_files: record("remove", settle_task),
			cancel_desktop_cut: record("cancel_cut", settle_task),
			paste_desktop_files: record("paste", settle_task),
			copy_desktop_files: record("copy"),
			cut_desktop_files: record("cut"),
			open_desktop_files: record("open"),
		},
	}

	const module = await load_module(
		"widget/Desktop/components/Grid.tsx",
		imports,
	)

	const window_controllers: any[] = []
	module.attach_desktop_keyboard(
		{
			add_controller: (c) => window_controllers.push(c),
			get_display: () => ({
				translate_key: (code, modifiers, group) => [
					code === 54 && modifiers === control && group === 0,
					keys.KEY_c,
				],
			}),
		},
		grid,
	)

	const keyboard = window_controllers[0]
	const view = mount(() =>
		module.DesktopGrid({
			monitor,
			grid,
		}),
	)
	t.after(view.dispose)
	const tree = view.tree
	calls.splice(1)
	return {
		calls,
		errors,
		widget_maps,
		monitor,
		grid,
		set_grid,
		set_enabled,
		set_rename_path,

		Widget,
		selected,
		select: set_selected,
		set_now: (value: number) => {
			now = value
		},
		fail_tasks: (error: unknown) => {
			failure = error
		},
		press: (key: number, modifiers = 0, code = 0) =>
			keyboard.handlers.get("key-pressed")(keyboard, key, code, modifiers),
		release: (key: number) =>
			keyboard.handlers.get("key-released")(keyboard, key),
		capture: async (run: () => unknown) => {
			const original_error = console.error
			const capture = t.mock.method(console, "error", (...args) => {
				if (String(args[0]).startsWith("desktop.")) errors.push(args)
				else original_error(...args)
			})
			try {
				run()
				await settle()
			} finally {
				capture.mock.restore()
			}
		},
		find: (type, props: Record<string, unknown> = {}) =>
			nodes(tree).filter(
				(node) =>
					node.type === type &&
					Object.entries(props).every(
						([key, value]) => node.props[key] === value,
					),
			),
	}
}

test("keyboard shortcuts act on the selection and report failed async actions", async (t) => {
	const fixture = await grid_fixture(t)
	assert.deepEqual(fixture.calls.shift(), [
		"key_controller",
		{ propagation_phase: 1 },
	])
	assert.equal(fixture.press(keys.KEY_Shift_L), false)
	fixture.release(keys.KEY_Shift_R)
	fixture.release(keys.KEY_a)
	assert.deepEqual(fixture.calls.splice(0), [
		["set_shift_held", true],
		["set_shift_held", false],
	])

	fixture.select(["/d/two"])
	assert.equal(fixture.press(keys.KEY_Escape), true)
	assert.equal(fixture.press(keys.KEY_Delete, shift), true)
	assert.equal(fixture.press(keys.KEY_Delete), true)
	assert.equal(fixture.press(keys.KEY_A, control), true)
	assert.equal(fixture.press(keys.KEY_c, control), true)
	assert.equal(fixture.press(keys.KEY_X, control), true)

	fixture.select([])
	assert.equal(fixture.press(keys.KEY_x, control), true)
	assert.equal(fixture.press(keys.KEY_V, control), true)
	assert.equal(fixture.press(keys.KEY_a), false)
	assert.equal(fixture.press(99999), false)
	assert.equal(fixture.press(99999, control), false)
	assert.equal(fixture.press(keys.KEY_Escape, control), true)
	assert.deepEqual(fixture.calls.splice(0), [
		["hide"],
		["remove", ["/d/two"], { permanently: true }],
		["remove", ["/d/two"], { permanently: false }],
		["select", ["/d/one", "/d/two", "/d/three"]],
		["copy", ["/d/one", "/d/two", "/d/three"]],
		["cut", ["/d/one", "/d/two", "/d/three"]],
		["cancel_cut"],
		["paste", "monitor:a"],
		["hide"],
	])

	fixture.fail_tasks(new Error("busy"))
	await fixture.capture(() => {
		fixture.select(["/d/one"])
		fixture.press(keys.KEY_Delete)
		fixture.select([])
		fixture.press(keys.KEY_x, control)
		fixture.press(keys.KEY_v, control)
	})
	assert.deepEqual(
		fixture.errors.map(([tag, error]) => [tag, (error as Error).message]),
		[
			["desktop.keyboard: Failed to remove files", "busy"],
			["desktop.keyboard: Failed to cancel cut", "busy"],
			["desktop.keyboard: Failed to paste files", "busy"],
		],
	)
})

test("Tab, Return and F2 step, open and rename a single selection", async (t) => {
	const fixture = await grid_fixture(t)
	fixture.calls.splice(0)
	fixture.select(["/d/one"])
	assert.equal(fixture.press(keys.KEY_Tab), true)
	assert.deepEqual(fixture.selected.peek(), ["/d/two"])
	assert.equal(fixture.press(keys.KEY_Tab, shift), true)
	assert.deepEqual(fixture.selected.peek(), ["/d/one"])
	assert.equal(fixture.press(keys.KEY_ISO_Left_Tab), true)
	assert.deepEqual(fixture.selected.peek(), ["/d/three"])
	assert.equal(fixture.press(keys.KEY_Return), true)
	assert.equal(fixture.press(keys.KEY_F2), true)

	fixture.select(["/d/one", "/d/two"])
	assert.equal(fixture.press(keys.KEY_Return), true)
	assert.equal(fixture.press(keys.KEY_F2), true)
	assert.deepEqual(
		fixture.calls.filter(([name]) => name !== "select"),
		[
			["open", ["/d/three"]],
			["rename.begin", "/d/three"],
		],
	)

	fixture.set_grid({ ...fixture.grid.peek(), files: [] })
	fixture.select([])
	fixture.calls.splice(0)
	assert.equal(fixture.press(keys.KEY_Tab), true)
	assert.deepEqual(fixture.calls, [])
})

test("rename and disabled desktop limit the keyboard", async (t) => {
	const fixture = await grid_fixture(t)
	fixture.calls.splice(0)
	fixture.set_rename_path("/d/one")
	assert.equal(fixture.press(keys.KEY_Delete), false)
	assert.equal(fixture.press(keys.KEY_Escape), true)
	assert.deepEqual(fixture.calls.splice(0), [["rename.cancel"]])

	fixture.set_rename_path(null)
	fixture.set_enabled(false)
	assert.equal(fixture.press(keys.KEY_Escape), false)
	assert.equal(fixture.press(keys.KEY_Shift_L), false)
	assert.deepEqual(fixture.calls, [["set_shift_held", true]])
})

function gesture({
	picked = null as unknown,
	modifiers = 0,
	root = null as unknown,
	translated = true,
} = {}) {
	const widget = {
		pick: () => picked,
		get_root: () => root,
		translate_coordinates: (_root, x, y) => [translated, x + 100, y + 200],
	}
	return {
		resets: 0,
		get_widget: () => widget,
		get_current_event_state: () => modifiers,
		reset() {
			this.resets++
		},
	}
}

test("clicks on empty desktop clear selection, commit renames and open the context menu", async (t) => {
	const fixture = await grid_fixture(t)
	const [left] = fixture.find("GestureClick", { button: primary })
	const [right] = fixture.find("GestureClick", { button: secondary })
	fixture.calls.splice(0)
	fixture.select(["/d/one"])
	const icon = {
		get_parent: () => null,
		has_css_class: (name) => name === "desktop-icon",
	}
	const label = { get_parent: () => icon, has_css_class: () => false }
	left.props.onPressed(gesture({ picked: label }), 1, 5, 5)
	left.props.onPressed(
		gesture({
			picked: { get_parent: () => label, has_css_class: () => false },
		}),
		1,
		5,
		5,
	)
	right.props.onPressed(gesture({ picked: label }), 1, 5, 5)
	assert.deepEqual(fixture.calls.splice(0), [])

	left.props.onPressed(gesture(), 1, 5, 5)
	assert.deepEqual(fixture.calls.splice(0), [["select", []], ["hide"]])

	fixture.set_rename_path("/d/one")
	left.props.onPressed(gesture(), 1, 5, 5)
	assert.deepEqual(fixture.calls.splice(0), [["rename.commit"]])

	right.props.onPressed(
		gesture({ modifiers: shift, root: new fixture.Widget() }),
		1,
		5,
		6,
	)
	right.props.onPressed(gesture({ root: {} }), 1, 7, 8)
	right.props.onPressed(
		gesture({ root: new fixture.Widget(), translated: false }),
		1,
		9,
		4,
	)
	assert.deepEqual(fixture.calls.splice(0), [
		["rename.commit"],
		["select", []],
		[
			"show",
			{
				monitor: fixture.monitor,
				monitor_id: "monitor:a",
				x: 105,
				y: 206,
				shift: true,
			},
		],
		["rename.commit"],
		["select", []],
		[
			"show",
			{
				monitor: fixture.monitor,
				monitor_id: "monitor:a",
				x: 7,
				y: 8,
				shift: false,
			},
		],
		["rename.commit"],
		["select", []],
		[
			"show",
			{
				monitor: fixture.monitor,
				monitor_id: "monitor:a",
				x: 9,
				y: 4,
				shift: false,
			},
		],
	])

	fixture.set_enabled(false)
	left.props.onPressed(gesture(), 1, 5, 5)
	right.props.onPressed(gesture(), 1, 5, 5)
	assert.deepEqual(fixture.calls, [])
})

test("rubber band selection is throttled, finalized past 5px and hidden afterwards", async (t) => {
	const fixture = await grid_fixture(t)
	const [band] = fixture.find("GestureDrag")
	const [box] = fixture.find("box", { class: "selection-rectangle" })
	const [overlay] = fixture.find("overlay")
	assert.ok(overlay.overlays.includes(box))
	assert.equal(box.get_parent(), overlay)
	fixture.calls.splice(0)
	const busy = gesture({
		picked: { get_parent: () => ({ has_css_class: () => true }) },
	})
	band.props.onDragBegin(busy, 1, 1)
	assert.equal(busy.resets, 1)
	assert.equal(box.visible, false)

	band.props.onDragUpdate(gesture(), 4, 4)
	assert.deepEqual(fixture.calls.splice(0), [])

	band.props.onDragBegin(gesture(), 12, 3)
	assert.equal(box.visible, true)
	assert.deepEqual(fixture.calls.splice(0), [["hide"], ["select", ["/d/two"]]])

	fixture.set_now(10_000)
	band.props.onDragUpdate(gesture(), -4, 9)
	assert.deepEqual(
		[box.marginStart, box.marginTop, box.widthRequest, box.heightRequest],
		[8, 3, 4, 9],
	)
	assert.deepEqual(fixture.calls.splice(0), [])

	fixture.set_now(16_000)
	band.props.onDragUpdate(gesture(), -4, 9)
	assert.deepEqual(fixture.calls.splice(0), [
		["select", ["/d/one", "/d/two", "/d/three"]],
	])

	fixture.set_now(20_000)
	band.props.onDragUpdate(gesture(), -12, 0)
	assert.deepEqual(fixture.calls.splice(0), [])

	fixture.set_now(32_000)
	band.props.onDragUpdate(gesture(), -12, 0)
	assert.deepEqual(fixture.calls.splice(0), [["select", ["/d/one", "/d/two"]]])

	fixture.set_now(40_000)
	band.props.onDragUpdate(gesture(), -12, 0)
	band.props.onDragEnd(gesture(), 3, 4)
	assert.deepEqual(fixture.calls.splice(0), [["redraw"]])
	assert.equal(box.visible, false)
	assert.deepEqual([box.widthRequest, box.heightRequest], [0, 0])

	band.props.onDragBegin(gesture(), 12, 3)
	band.props.onDragUpdate(gesture(), 0, 9)
	assert.deepEqual(fixture.calls.splice(0), [
		["hide"],
		["select", ["/d/two"]],
		["select", ["/d/two", "/d/three"]],
	])

	band.props.onDragEnd(gesture(), 0, 0)

	band.props.onDragBegin(gesture(), 12, 3)
	fixture.calls.splice(0)
	band.props.onDragEnd(gesture(), -5, 5)
	assert.deepEqual(fixture.calls.splice(0), [["redraw"]])

	band.props.onDragBegin(gesture(), 12, 3)
	fixture.calls.splice(0)
	band.props.onDragEnd(gesture(), -6, 0)
	assert.deepEqual(fixture.calls.splice(0), [
		["select", ["/d/one", "/d/two"]],
		["redraw"],
	])

	band.props.onDragBegin(gesture(), 12, 3)
	fixture.calls.splice(0)
	band.props.onDragEnd(gesture(), 0, 9)
	assert.deepEqual(fixture.calls.splice(0), [
		["select", ["/d/two", "/d/three"]],
		["redraw"],
	])

	fixture.set_enabled(false)
	band.props.onDragBegin(gesture(), 0, 0)
	assert.deepEqual(fixture.calls, [])
})

test("icons are laid out on their slots and follow slot changes", async (t) => {
	const fixture = await grid_fixture(t)
	const [overlay] = fixture.find("overlay")
	const [container] = fixture.find("Fixed")
	const [drag_layer] = fixture.find("DragLayer")
	const [selection] = fixture.find("box", { class: "selection-rectangle" })
	assert.equal(container.get_parent(), overlay)
	assert.deepEqual(overlay.overlays, [selection, drag_layer])
	assert.equal(drag_layer.get_parent(), overlay)
	assert.equal(overlay.heightRequest, 25)
	const icons = fixture.find("icon")
	assert.deepEqual(container.children, icons)
	for (const icon of icons) assert.equal(icon.get_parent(), container)
	assert.deepEqual(
		icons.map((icon) => icon.rectangle),
		[
			{ width: 10, height: 10, x: 0, y: 0 },
			{ width: 10, height: 10, x: 10, y: 0 },
			{ width: 10, height: 10, x: 10, y: 10 },
		],
	)

	fixture.set_grid({ ...fixture.grid.peek(), metrics: null })
	assert.equal(overlay.heightRequest, 700)
	fixture.monitor.geometry = { width: 400, height: 800 }
	fixture.monitor.emit("notify::geometry")
	assert.equal(overlay.heightRequest, 800)

	fixture.set_grid({
		...fixture.grid.peek(),
		metrics: {
			cell_width: 20,
			cell_height: 15,
			rows: 2,
			columns: 3,
			offset_x: 5,
			offset_y: 7,
			padding_bottom: 5,
		},
		positions: { "/d/one": 4, "/d/two": 1, "/d/three": 2 },
	})
	assert.equal(overlay.heightRequest, 42)
	assert.deepEqual(icons[0].rectangle, {
		width: 20,
		height: 15,
		x: 25,
		y: 22,
	})
	assert.deepEqual(icons[1].rectangle, {
		width: 20,
		height: 15,
		x: 25,
		y: 7,
	})

	const removed = icons[1]
	fixture.set_grid({
		...fixture.grid.peek(),
		files: [{ path: "/d/one" }, { path: "/d/three" }],
		positions: { "/d/one": 5, "/d/three": 0 },
	})
	assert.deepEqual(icons[0].rectangle, {
		width: 20,
		height: 15,
		x: 45,
		y: 22,
	})
	assert.deepEqual(removed.rectangle, {
		width: 20,
		height: 15,
		x: 25,
		y: 7,
	})
	assert.equal(removed.get_parent(), null)
	assert.deepEqual(container.children, [icons[0], icons[2]])
	assert.equal(icons[2].get_parent(), container)
	assert.equal(fixture.widget_maps[0].has("/d/two"), false)
	assert.deepEqual(fixture.find("icon"), [icons[0], icons[2]])

	const equivalent = fixture.grid.peek().files.map((file) => ({ ...file }))
	fixture.set_grid({ ...fixture.grid.peek(), files: equivalent })
	assert.deepEqual(fixture.find("icon"), [icons[0], icons[2]])

	const changed = equivalent.map((file) =>
		file.path === "/d/one" ? { ...file, display_name: "Renamed" } : file,
	)
	fixture.set_grid({ ...fixture.grid.peek(), files: changed })
	assert.notEqual(fixture.find("icon")[0], icons[0])
	assert.equal(icons[0].get_parent(), null)
	assert.deepEqual(container.children, fixture.find("icon"))
	assert.equal(fixture.widget_maps[0].get("/d/one"), fixture.find("icon")[0])
})

test("replacing an image in place refreshes only its preview and preserves its slot", async (t) => {
	const fixture = await grid_fixture(t)
	const image = {
		path: "/d/photo.png",
		display_name: "Photo",
		content_type: "image/png",
		icon: "image-x-generic",
	}
	const rescan = (modified_usec: number) =>
		fixture.set_grid({
			...fixture.grid.peek(),
			files: [{ path: "/d/one" }, { ...image, modified_usec }],
			positions: { "/d/one": 0, [image.path]: 4 },
		})
	rescan(100)
	const [neighbor, original] = fixture.find("icon")
	rescan(101)
	const [unchanged, replacement] = fixture.find("icon")
	assert.equal(unchanged, neighbor)
	assert.notEqual(replacement, original)
	assert.equal(original.get_parent(), null)
	assert.equal(fixture.widget_maps[0].get(image.path), replacement)
	assert.deepEqual(replacement.rectangle, {
		width: 10,
		height: 10,
		x: 10,
		y: 10,
	})
})

test("grid shares its icon widgets with the drag controller", async (t) => {
	const fixture = await grid_fixture(t)
	const [widget] = fixture.find("icon")
	assert.equal(fixture.widget_maps.length, 1)
	assert.equal(fixture.widget_maps[0].get("/d/one"), widget)
	assert.equal(widget.monitor_id, "monitor:a")
	fixture.set_grid({
		...fixture.grid.peek(),
		files: fixture.grid.peek().files.slice(1),
	})
	assert.equal(fixture.widget_maps[0].has("/d/one"), false)
})

test("Ctrl shortcuts fall back to the first keyboard group", async (t) => {
	const fixture = await grid_fixture(t)
	fixture.select(["/d/one"])
	assert.equal(fixture.press(0x6d3, control, 54), true)
	assert.deepEqual(fixture.calls.at(-1), ["copy", ["/d/one"]])
})
