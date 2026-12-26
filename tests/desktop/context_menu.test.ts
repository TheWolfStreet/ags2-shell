import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import {
	create_jsx,
	emitter,
	gnim,
	mount,
	push_idle,
	nodes,
	tick,
	type node,
} from "../helpers.ts"

async function context_menu_fixture(t: TestContext) {
	const [selected, set_selected] = gnim.createState([] as string[])
	const [enabled, set_enabled] = gnim.createState(true)
	let generation = 0
	let open_behaviour = "ok"
	const calls: unknown[][] = []
	const idles: (() => void)[] = []
	const timeouts: { ms: number; run: () => void }[] = []
	const entries = new Map<string, string | null>()
	const files = new Map<string, { content_type: string }>()
	const runtime = create_jsx((type, props, raw) => {
		const widget = { type, props }
		if (raw.class === "contents")
			Object.assign(widget, {
				measure: () => [0, 100],
				compute_bounds: () => [false, null],
			})
		if (type !== "window") return widget

		const window = emitter({ fields: widget })
		let visible = false
		Object.defineProperty(window, "visible", {
			get: () => visible,
			set(value: boolean) {
				if (visible === value) return
				visible = value
				window.emit("notify::visible")
			},
		})
		return Object.assign(window, { get_visible: () => visible })
	})

	const imports = {
		ags: { ...gnim },
		"ags/gtk4": {
			Astal: {
				WindowAnchor: { TOP: 1, LEFT: 4 },
				Layer: { TOP: 2 },
				Exclusivity: { IGNORE: 0 },
				Keymode: { ON_DEMAND: 2 },
			},
			Gdk: { KEY_Escape: 27, KEY_Shift_L: 50, KEY_Shift_R: 62 },
			Gtk: {
				Align: { START: 1, END: 2, CENTER: 3, FILL: 0 },
				Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
				Separator: "separator",
				EventControllerKey: "keys",
				EventControllerMotion: "motion",
				GestureClick: "click",
			},
		},
		"ags/gtk4/jsx-runtime": runtime,
		"$lib/time": {
			idle: push_idle(idles),
			timeout: (ms, run) => timeouts.push({ ms, run }),
		},
		"gi://Graphene": {
			default: {
				Point: class {
					declare x: number
					declare y: number

					constructor({ x, y }) {
						this.x = x
						this.y = y
					}
				},
			},
		},

		"$lib/windowing": {
			schedule_monitor_window_release: (window) =>
				calls.push(["release", window]),
		},
		"$shell/options": {
			default: {
				desktop: {
					enabled,
				},
			},
		},
		"../desktop_model": {
			default_monitor: "monitor:default",
			copy_desktop_files: (paths) => calls.push(["copy", paths]),
			cut_desktop_files: (paths) => calls.push(["cut", paths]),
			open_desktop_files: (paths) => {
				calls.push(["open", paths])
				if (open_behaviour === "throw") throw new Error("boom")
				if (open_behaviour === "reject")
					return Promise.reject(new Error("later"))
				if (open_behaviour === "resolve") return Promise.resolve()
			},
			paste_desktop_files: (id) => calls.push(["paste", id]),
			remove_desktop_files: (paths, options) =>
				calls.push(["remove", paths, options]),
			create_desktop_entry: async (id, options) => {
				calls.push(["create", id, options])
				return entries.get(options.kind) ?? null
			},
			desktop_file_by_path: (path) => files.get(path) ?? null,
			desktop_interaction: {
				selected,
				get generation() {
					return generation
				},
				invalidate_pending_rename() {
					generation++
				},
				rename: {
					begin(path) {
						generation++
						calls.push(["rename", path])
					},
				},
			},
		},
		"../file_operations": { directory_type: "inode/directory" },
		"./LauncherCreator": {
			DesktopLauncherCreator: {
				open: (id) => calls.push(["launcher", id]),
			},
		},
		"./OpenWith": {
			DesktopOpenWith: { open: (path) => calls.push(["open_with", path]) },
		},
	}

	const module = await load_module(
		"widget/Desktop/components/ContextMenu.tsx",
		imports,
	)
	const monitor = {
		name: "eDP-1",
		get_geometry: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
	}
	const mount_menu = (gdkmonitor: typeof monitor) =>
		mount(() => module.DesktopContextMenu({ gdkmonitor }))
	const { tree: window_tree, dispose } = mount_menu(monitor)
	t.after(dispose)
	const buttons = nodes(window_tree, "button")
	const button = (label: string) => {
		const found = buttons.find((item) => {
			const [text] = nodes(item, "label")
			return (text.label ?? text.props.label) === label
		})
		assert.ok(found, `no ${label} button`)
		return found
	}
	const controller = (type: string) => nodes(window_tree, type)[0]
	return {
		menu: module.desktop_context_menu,
		mount_menu,
		window_tree,
		dispose,
		monitor,
		calls,
		idles,
		timeouts,
		entries,
		files,
		buttons,
		button,
		controller,
		select(paths: string[]) {
			generation++
			set_selected(paths)
		},
		rename: imports["../desktop_model"].desktop_interaction.rename.begin,
		set_enabled,
		set_open_behaviour: (value: string) => {
			open_behaviour = value
		},
	}
}

function labels_of(button: node) {
	return nodes(button, "label").map((item) => [
		item.label ?? item.props.label,
		item.visible ?? item.props.visible ?? true,
	])
}

test("disabled show preserves state and hide clears the target and shift", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { menu, monitor } = fixture
	fixture.set_enabled(false)
	menu.show({ monitor, monitor_id: "m1", x: 3, y: 4 })
	assert.equal(menu.target.peek(), null)
	assert.deepEqual(menu.position.peek(), { x: 0, y: 0 })
	assert.equal(menu.shift_held.peek(), false)

	fixture.set_enabled(true)
	menu.show({ monitor, monitor_id: "m1", x: 3, y: 4, shift: true })
	assert.deepEqual(
		[
			menu.target.peek()?.monitor,
			menu.target.peek()?.monitor_id,
			menu.position.peek(),
			menu.shift_held.peek(),
		],
		[monitor, "m1", { x: 3, y: 4 }, true],
	)
	assert.equal(fixture.window_tree.visible, true)
	assert.equal(fixture.window_tree.marginLeft, 3)
	assert.equal(fixture.window_tree.marginTop, 4)

	menu.hide()
	assert.equal(menu.target.peek(), null)
	assert.equal(menu.shift_held.peek(), false)
	assert.equal(fixture.window_tree.visible, false)
	menu.show({ monitor, monitor_id: "m2", x: 8, y: 9 })
	assert.deepEqual(menu.position.peek(), { x: 8, y: 9 })
	assert.equal(fixture.window_tree.marginLeft, 8)
	assert.equal(fixture.window_tree.marginTop, 9)
})

test("menu entries follow the selection and run eligible actions on the active monitor", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { button, calls, files, menu, monitor } = fixture
	const visible = () =>
		fixture.buttons
			.filter((item) => item.visible ?? item.props.visible)
			.map((item) => labels_of(item)[0][0])

	fixture.select([])
	assert.deepEqual(visible(), [
		"Paste",
		"New Launcher",
		"New Folder",
		"New Text File",
	])

	files.set("/d/folder", { content_type: "inode/directory" })
	fixture.select(["/d/folder"])
	assert.deepEqual(visible(), [
		"Open",
		"Rename",
		"Cut",
		"Copy",
		"Paste",
		"Move to Trash",
	])

	files.set("/d/a.txt", { content_type: "text/plain" })
	fixture.select(["/d/a.txt"])
	assert.ok(visible().includes("Open With…"))

	fixture.select(["/d/a", "/d/b"])
	assert.deepEqual(visible(), ["Cut", "Copy", "Paste", "Move to Trash"])

	fixture.select(["/d/a.txt"])
	for (const label of [
		"Open",
		"Open With…",
		"Rename",
		"Cut",
		"Copy",
		"Paste",
		"Move to Trash",
	]) {
		menu.show({ monitor, monitor_id: "m7", x: 0, y: 0 })
		const action = button(label)
		assert.ok(action.visible ?? action.props.visible)
		action.props.onClicked()
	}
	fixture.select([])
	menu.show({ monitor, monitor_id: "m7", x: 0, y: 0 })
	const launcher = button("New Launcher")
	assert.ok(launcher.visible ?? launcher.props.visible)
	launcher.props.onClicked()
	assert.deepEqual(calls, [
		["open", ["/d/a.txt"]],
		["open_with", "/d/a.txt"],
		["rename", "/d/a.txt"],
		["cut", ["/d/a.txt"]],
		["copy", ["/d/a.txt"]],
		["paste", "m7"],
		["remove", ["/d/a.txt"], { permanently: false }],
		["launcher", "m7"],
	])
})

test("an empty selection makes open-with and rename do nothing and paste uses the monitor id", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { button, calls, menu, monitor } = fixture
	fixture.select([])
	button("Open With…").props.onClicked()
	button("Rename").props.onClicked()
	assert.deepEqual(calls, [])

	menu.show({ monitor, monitor_id: "m7", x: 0, y: 0 })
	button("Paste").props.onClicked()
	assert.deepEqual(calls, [["paste", "m7"]])
	assert.equal(menu.target.peek(), null)
})

test("shift switches removal to permanent with its own label and shortcut", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { calls, menu, monitor } = fixture
	fixture.select(["/d/a"])
	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0, shift: true })
	const remove = fixture.button("Delete Immediately")
	assert.deepEqual(labels_of(remove), [
		["Delete Immediately", true],
		["⇧⌫", true],
	])

	remove.props.onClicked()
	assert.deepEqual(calls, [["remove", ["/d/a"], { permanently: true }]])
	assert.deepEqual(labels_of(fixture.button("Paste")), [
		["Paste", true],
		["Ctrl+V", true],
	])
	assert.deepEqual(labels_of(fixture.button("New Folder"))[1], ["", false])
})

test("new folder and text file rename the created entry once the menu has hidden", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { button, calls, entries, idles, menu, monitor } = fixture
	fixture.select([])
	button("New Folder").props.onClicked()
	button("New Text File").props.onClicked()
	await tick()
	assert.deepEqual(calls, [
		["create", "monitor:default", { kind: "folder" }],
		["create", "monitor:default", { kind: "file" }],
	])
	assert.equal(idles.length, 0)

	calls.length = 0
	entries.set("folder", "/d/New Folder")
	entries.set("file", "/d/New Text File.txt")
	menu.show({ monitor, monitor_id: "m2", x: 0, y: 0 })
	button("New Folder").props.onClicked()
	assert.equal(fixture.window_tree.get_visible(), false)
	assert.equal(idles.length, 0)
	await tick()
	assert.equal(idles.length, 1)
	idles.shift()!()
	menu.show({ monitor, monitor_id: "m2", x: 0, y: 0 })
	button("New Text File").props.onClicked()
	assert.equal(fixture.window_tree.get_visible(), false)
	assert.equal(idles.length, 0)

	await tick()
	assert.equal(idles.length, 1)

	idles.shift()!()
	assert.deepEqual(calls, [
		["create", "m2", { kind: "folder" }],
		["rename", "/d/New Folder"],
		["create", "m2", { kind: "file" }],
		["rename", "/d/New Text File.txt"],
	])
})

test("creation without a visible menu still queues exactly one rename after hiding", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { menu, monitor, idles, button, calls, entries } = fixture
	entries.set("folder", "/d/New Folder")
	button("New Folder").props.onClicked()
	await tick()
	assert.equal(idles.length, 1)
	idles.shift()!()
	assert.deepEqual(calls, [
		["create", "monitor:default", { kind: "folder" }],
		["rename", "/d/New Folder"],
	])

	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	assert.equal(fixture.window_tree.get_visible(), true)
	fixture.window_tree.visible = false
	button("New Folder").props.onClicked()
	assert.equal(menu.target.peek(), null)
	assert.equal(fixture.window_tree.get_visible(), false)
	await tick()
	assert.equal(idles.length, 1)
	assert.equal(calls.length, 3)
	idles.shift()!()
	assert.deepEqual(calls.slice(2), [
		["create", "m1", { kind: "folder" }],
		["rename", "/d/New Folder"],
	])
})

test("a late creation cannot dismiss a newer menu or replace its rename", async (t) => {
	const { menu, monitor, idles, button, calls, entries } =
		await context_menu_fixture(t)
	entries.set("folder", "/d/New Folder")
	entries.set("file", "/d/New Text File.txt")
	const show = () => menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	show()
	button("New Folder").props.onClicked()
	assert.equal(menu.target.peek(), null)
	show()
	const newer = menu.target.peek()
	await tick()
	assert.strictEqual(menu.target.peek(), newer)
	assert.equal(idles.length, 0)

	button("New Text File").props.onClicked()
	await tick()
	assert.equal(idles.length, 1)
	idles.shift()!()
	assert.deepEqual(calls, [
		["create", "m1", { kind: "folder" }],
		["create", "m1", { kind: "file" }],
		["rename", "/d/New Text File.txt"],
	])
})

test("a queued rename yields to a new menu, selection, editor or monitor disposal", async (t) => {
	const {
		menu,
		monitor,
		idles,
		button,
		calls,
		entries,
		select,
		rename,
		dispose,
	} = await context_menu_fixture(t)
	entries.set("file", "/d/New Text File.txt")
	const show = () => menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	for (const interrupt of [
		show,
		() => select(["/d/a"]),
		() => rename("/d/b"),
		dispose,
	]) {
		select([])
		show()
		button("New Text File").props.onClicked()
		await tick()
		assert.equal(idles.length, 1)
		interrupt()
		const before = calls.slice()
		idles.shift()!()
		assert.deepEqual(calls, before)
	}
})

test("disposing an unrelated monitor during creation preserves inline naming", async (t) => {
	const { menu, monitor, mount_menu, button, entries, idles, calls } =
		await context_menu_fixture(t)
	const other = mount_menu({ ...monitor, name: "HDMI-1" })
	entries.set("folder", "/d/New Folder")
	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	button("New Folder").props.onClicked()
	other.dispose()
	await tick()
	assert.equal(idles.length, 1)
	idles.shift()!()
	assert.deepEqual(calls, [
		["create", "m1", { kind: "folder" }],
		["release", other.tree],
		["rename", "/d/New Folder"],
	])
})

test("a replacement menu on the same monitor cannot inherit a pending rename", async (t) => {
	const { menu, monitor, mount_menu, button, entries, idles, calls } =
		await context_menu_fixture(t)
	entries.set("file", "/d/New Text File.txt")
	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	button("New Text File").props.onClicked()
	const replacement = mount_menu(monitor)
	t.after(replacement.dispose)
	await tick()
	for (const run of idles) run()
	assert.deepEqual(calls, [["create", "m1", { kind: "file" }]])
})

test("disposing the menu releases its window and clears the active target", async (t) => {
	const fixture = await context_menu_fixture(t)
	fixture.menu.show({ monitor: fixture.monitor, monitor_id: "m1", x: 0, y: 0 })
	assert.equal(fixture.window_tree.visible, true)

	fixture.dispose()
	assert.equal(fixture.menu.target.peek(), null)
	assert.deepEqual(fixture.calls, [["release", fixture.window_tree]])
})

test("leaving hides after 100 ms only when the pointer is outside both surfaces", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { menu, monitor, timeouts } = fixture
	const motion = fixture.controller("motion").props
	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	menu.enter_desktop()
	motion.onLeave()
	assert.deepEqual(
		timeouts.map((entry) => entry.ms),
		[100],
	)

	timeouts[0].run()
	assert.equal(menu.target.peek()?.monitor, monitor)

	menu.leave_desktop()
	motion.onEnter()
	timeouts[1].run()
	assert.equal(menu.target.peek()?.monitor, monitor)

	motion.onLeave()
	timeouts[2].run()
	assert.equal(menu.target.peek(), null)
})

test("shift keys track the shift state and escape hides the menu", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { menu, monitor } = fixture
	const keys = fixture.controller("keys").props
	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	assert.equal(keys.onKeyPressed(null, 50), false)
	assert.equal(menu.shift_held.peek(), true)
	assert.equal(keys.onKeyReleased(null, 62), false)
	assert.equal(menu.shift_held.peek(), false)
	assert.equal(keys.onKeyPressed(null, 62), false)
	assert.equal(menu.shift_held.peek(), true)
	assert.equal(keys.onKeyReleased(null, 50), false)
	assert.equal(menu.shift_held.peek(), false)
	assert.equal(keys.onKeyPressed(null, 65), false)
	assert.equal(keys.onKeyReleased(null, 65), false)
	assert.equal(menu.target.peek()?.monitor, monitor)
	assert.equal(keys.onKeyPressed(null, 27), true)
	assert.equal(menu.target.peek(), null)
})

test("menu margins keep measured contents inside the active output", async (t) => {
	const fixture = await context_menu_fixture(t)
	Object.assign(fixture.monitor, {
		get_geometry: () => ({ x: 900, y: 200, width: 800, height: 600 }),
	})
	const content = nodes(fixture.window_tree).find(
		(item) => item.props.class === "contents",
	)
	content.measure = (_orientation, width) => [0, width === -1 ? 200 : 150]
	fixture.menu.show({
		monitor: fixture.monitor,
		monitor_id: "m1",
		x: 790,
		y: 590,
	})
	assert.equal(fixture.window_tree.marginLeft, 600)
	assert.equal(fixture.window_tree.marginTop, 450)

	fixture.set_enabled(false)
	fixture.window_tree.props.onHide()
	assert.equal(fixture.menu.target.peek(), null)
})

test("clicks outside the menu content hide it", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { menu, monitor } = fixture
	const click = fixture.controller("click").props
	const content_tree = nodes(fixture.window_tree).find(
		(item) => item.props.class === "contents",
	)
	const widget = {}
	const controller = { get_widget: () => widget }
	const show = () => menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })

	show()
	click.onPressed(controller, 1, 5, 5)
	assert.equal(menu.target.peek(), null)

	let computed = true
	content_tree.compute_bounds = (target) => {
		assert.equal(target, widget)
		return [
			computed,
			{ contains_point: (point) => point.x < 10 && point.y < 10 },
		]
	}
	show()
	click.onPressed(controller, 1, 5, 5)
	assert.equal(menu.target.peek()?.monitor, monitor)

	click.onPressed(controller, 1, 50, 5)
	assert.equal(menu.target.peek(), null)

	show()
	computed = false
	click.onPressed(controller, 1, 5, 5)
	assert.equal(menu.target.peek(), null)

	show()
	click.onPressed({ get_widget: () => null }, 1, 5, 5)
	assert.equal(menu.target.peek(), null)
})

test("failing actions are logged with the menu tag after the menu hides", async (t) => {
	const fixture = await context_menu_fixture(t)
	const { menu, monitor } = fixture
	const logged: unknown[][] = []
	t.mock.method(console, "error", (tag, error) => {
		if (String(tag).startsWith("desktop."))
			logged.push([tag, String(error), menu.target.peek() !== null])
	})

	fixture.select(["/d/a"])
	const open = fixture.button("Open")
	for (const behaviour of ["throw", "reject", "resolve", "ok"]) {
		fixture.set_open_behaviour(behaviour)
		menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
		open.props.onClicked()
		assert.equal(menu.target.peek(), null)
	}
	assert.deepEqual(logged, [
		["desktop.menu: Action failed", "Error: boom", false],
	])

	await tick()
	assert.deepEqual(logged, [
		["desktop.menu: Action failed", "Error: boom", false],
		["desktop.menu: Action failed", "Error: later", false],
	])
})

test("a menu that opens under the pointer survives the desktop losing it", async (t) => {
	const { menu, monitor, timeouts } = await context_menu_fixture(t)
	menu.show({ monitor, monitor_id: "m1", x: 0, y: 0 })
	menu.leave_desktop()
	timeouts[0].run()
	assert.equal(menu.target.peek()?.monitor, monitor)

	menu.leave_menu()
	timeouts[1].run()
	assert.equal(menu.target.peek(), null)
})
