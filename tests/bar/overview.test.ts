import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import {
	nodes,
	tick,
	with_hyprland_command,
	capture_idle,
	capture_timer,
	create_jsx,
	emitter,
	gnim,
	mount,
	type fake_idle,
	type fake_timer,
	make as make_node,
} from "../helpers.ts"

async function overview_fixture(
	client: Record<string, any> | null = null,
	{
		focused_client = null as object | null,
		focused_workspace = null as object | null,
		workspace = null as object | null,
		overview_scale = 100,
	} = {},
) {
	const requests: ((source: unknown, result: object) => void)[] = []
	const timers: fake_timer[] = []
	const idles: fake_idle[] = []
	const messages: string[] = []
	const moves: [number, string][] = []
	let toggle
	let refreshes = 0

	const [scale, set_scale] = gnim.createState(overview_scale)
	const [focused_window, set_focused_window] = gnim.createState(focused_client)
	const [client_list, set_client_list] = gnim.createState(
		client ? [client] : [],
	)
	const [placement, set_placement] = gnim.createState(0)
	if (client && workspace) client.workspace = workspace
	class Fixed {
		static $gtype = "GtkFixed"
		type = "fixed"
		children: any[] = []
		positions = new Map()

		move(child, x, y) {
			this.positions.set(child, [x, y])
		}
	}
	const make = (type) => {
		if (type === Fixed) return new Fixed()
		return make_node(type)
	}
	const jsx = create_jsx(make)

	const hyprland = emitter({
		fields: {
			clients: [] as unknown[],
			workspaces: [],
			monitors: [],
			focusedWorkspace: focused_workspace,
			focusedMonitor: null,
			get_workspace: () => workspace,
			get_focused_monitor: () => null,
			get_client: (address) => (address === "0xdef" ? null : {}),
			message_async: async (message) => {
				messages.push(message)
				return "ok"
			},
			sync_clients: (callback) => {
				requests.push(callback)
			},
			sync_clients_finish: (result) => {
				if (result.error) throw result.error
			},
		},
	})

	const { Overview } = await load_module(
		"widget/Bar/components/Overview/index.tsx",
		{
			ags: gnim,
			"$lib/time": {
				idle: capture_idle(idles),
				timeout: capture_timer(timers),
			},
			"$lib/app": { default: { get_window: () => null } },
			"ags/gtk4": {
				Astal: { Layer: { OVERLAY: 1 } },
				Gdk: {
					DragAction: { MOVE: 1 },
					BUTTON_MIDDLE: 2,
					ContentProvider: { new_for_value: (value) => value },
					ContentFormats: { new_for_gtype: (value) => value },
				},
				Gtk: {
					Align: { CENTER: 1, FILL: 2 },
					GestureClick: "gesture-click",
					DragSource: "drag-source",
					DropTarget: "drop-target",
					Fixed,
					WidgetPaintable: { new: (widget) => ({ paints: widget }) },
				},
			},
			"ags/gtk4/jsx-runtime": jsx,
			"ags/gobject": { default: { TYPE_STRING: 1 } },
			"widget/shared/PopupWindow": {
				PopupWindow: (props) => jsx.jsx("popup-window", props),
			},
			"../PanelButton": { PanelButton: () => null },
			"$lib/hyprland": with_hyprland_command({ hyprland }),
			"$lib/windowing": {
				fallback_monitor_width: 1920,
				fallback_monitor_height: 1080,
				close_client: (target) => target.kill(),
				create_client_title_accessor: () => null,
				create_workspace_clients: (id) =>
					gnim.createMemo(() => {
						placement()
						return client_list().filter(
							(item) => !item.workspace || item.workspace.id === id,
						)
					}),
				focus_client: (target) => target.focus(),
				focused_window_client: focused_window,
				move_client_to_workspace: (address, workspace_id) =>
					moves.push([workspace_id, address]),
				on_window_toggle: (_name, callback) => {
					toggle = callback
					return () => {}
				},
				client_placement_version: placement,
				refresh_client_placement: () => {
					refreshes++
				},
			},
			"$shell/options": {
				scaled: (px) => gnim.createComputed(() => px),
				scale_factor: (percent) => percent() / 100,
				default: {
					overview: {
						workspaces: () => 1,
						scale,
					},
					scale: gnim.createComputed(() => 100),
				},
			},
		},
	)

	const { tree: root, dispose } = mount(() => Overview.Window())
	return {
		root,
		Fixed,
		requests,
		timers,
		idles,
		hyprland,
		messages,
		moves,
		set_scale,
		set_focused_window,
		set_client_list,
		set_placement,
		toggle: (visible) => toggle(visible),
		finish: (index) => requests[index](null, {}),
		fail: (index, error) => requests[index](null, { error }),
		fire: (index) => {
			timers[index].cancelled = true
			timers[index].callback()
		},
		flush_idles: () => {
			for (const idle of idles.splice(0)) if (!idle.cancelled) idle.callback()
		},
		refreshes: () => refreshes,
		cleanup: dispose,
	}
}

function example_client(counts = { focused: 0, killed: 0 }) {
	return emitter({
		fields: {
			address: "0x1",
			get_address: () => "0x1",
			width: 800,
			height: 600,
			class: "example",
			x: 200,
			y: 100,
			monitor: null,
			workspace: null,
			get_x() {
				return this.x
			},
			get_y() {
				return this.y
			},
			get_workspace() {
				return this.workspace
			},
			focus: () => {
				counts.focused++
			},
			kill: () => {
				counts.killed++
			},
		},
	})
}

function client_button(root) {
	return nodes(root).find(
		(node) =>
			node.type === "button" &&
			node.children.some((child) => child.type === "drag-source"),
	)
}

test("overview client middle click kills and resets without focusing; primary click and drag remain", async () => {
	const counts = { focused: 0, killed: 0 }
	let resets = 0
	const fixture = await overview_fixture(example_client(counts))
	const button = client_button(fixture.root)
	assert.ok(button)
	const gesture = button.children.find(
		(child) => child.type === "gesture-click",
	)
	assert.ok(gesture)
	assert.equal(gesture.props.button, 2)
	assert.equal(
		button.children.find((child) => child.type === "drag-source").props.content,
		"0x1",
	)

	gesture.reset = () => {
		resets++
	}
	gesture.emit("pressed")
	assert.equal(counts.killed, 1)
	assert.equal(resets, 1)
	assert.equal(counts.focused, 0)

	button.emit("clicked")
	assert.equal(counts.focused, 1)
	assert.equal(counts.killed, 1)
	fixture.cleanup()
})

test("overview detaches removed clients and places newly attached clients", async () => {
	const original = example_client()
	const fixture = await overview_fixture(original)
	const first = client_button(fixture.root)
	assert.ok(first)
	const fixed = first.get_parent()
	assert.ok(fixed instanceof fixture.Fixed)
	assert.deepEqual(fixed.children, [first])
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(first), [18, 9])

	fixture.set_client_list([])
	assert.equal(first.get_parent(), null)
	assert.deepEqual(fixed.children, [])
	assert.equal(client_button(fixture.root), undefined)
	assert.equal(original.listeners.size, 0)

	const replacement = example_client()
	replacement.x = 300
	fixture.set_client_list([replacement])
	const second = client_button(fixture.root)
	assert.ok(second)
	assert.notEqual(second, first)
	assert.equal(second.get_parent(), fixed)
	assert.deepEqual(fixed.children, [second])
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(second), [27, 9])
	fixture.cleanup()
})

test("moving a client out of the overview cannot revive its placement watcher", async () => {
	const fixture = await overview_fixture()
	const workspace = emitter({ fields: { id: 1, monitor: null } })
	const client = { ...example_client(), workspace }
	fixture.set_client_list([client])
	for (const version of [1, 3]) {
		assert.ok(client_button(fixture.root))
		fixture.flush_idles()
		workspace.id = 2
		fixture.set_placement(version)
		assert.equal(client_button(fixture.root), undefined)
		assert.equal(client.listeners.size, 0)
		assert.equal(workspace.listeners.size, 0)
		assert.equal(fixture.idles.length, 0)

		workspace.id = 1
		fixture.set_placement(version + 1)
	}
	fixture.cleanup()
	assert.equal(client.listeners.size, 0)
	assert.equal(fixture.hyprland.listeners.size, 0)
})

test("overview clients and workspaces scale, highlight focus and track their sources", async () => {
	const counts = { focused: 0, killed: 0 }
	const client = example_client(counts)
	const fixture = await overview_fixture(client, {
		focused_client: { address: "0x1" },
		focused_workspace: { id: 1 },
	})
	const button = client_button(fixture.root)
	assert.deepEqual(button.cssClasses, ["client", "active"])
	assert.equal(button.widthRequest, 72)
	assert.equal(button.heightRequest, 54)

	const workspace = nodes(fixture.root).find(
		(node) => node.type === "button" && node.props.name === "1",
	)
	assert.deepEqual(workspace.cssClasses, ["workspace", "active"])
	const size = workspace.css.match(
		/min-width: ([\d.]+)px; min-height: ([\d.]+)px;/,
	)
	assert.ok(size)
	assert.ok(Math.abs(Number(size[1]) - 172.8) < 0.001)
	assert.ok(Math.abs(Number(size[2]) - 97.2) < 0.001)
	fixture.flush_idles()
	const fixed = button.get_parent()
	assert.ok(fixed instanceof fixture.Fixed)
	assert.ok(fixed.children.includes(button))
	assert.deepEqual(fixed.positions.get(button), [18, 9])

	client.x = 300
	client.emit("notify::x")
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(button), [27, 9])
	client.y = 200
	client.emit("notify::y")
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(button), [27, 18])
	client.x = 320
	client.emit("notify::monitor")
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(button), [29, 18])
	client.x = 340
	client.emit("notify::workspace")
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(button), [31, 18])
	client.x = 360
	fixture.set_placement(1)
	fixture.flush_idles()
	assert.deepEqual(fixed.positions.get(button), [32, 18])
	client.width = 900
	client.emit("notify::width")
	assert.equal(button.widthRequest, 81)
	client.height = 700
	client.emit("notify::height")
	assert.equal(button.heightRequest, 63)
	fixture.set_focused_window({ address: "0x2" })
	assert.deepEqual(button.cssClasses, ["client"])
	fixture.hyprland.focusedWorkspace = { id: 2 }
	fixture.hyprland.emit("notify::focused-workspace")
	assert.deepEqual(workspace.cssClasses, ["workspace"])

	fixture.cleanup()
	assert.equal(client.listeners.size, 0)
	assert.equal(fixture.hyprland.listeners.size, 0)
	assert.equal(fixture.idles.filter((idle) => !idle.cancelled).length, 0)
	const idle_count = fixture.idles.length
	client.x = 400
	client.emit("notify::x")
	assert.equal(fixture.idles.length, idle_count)

	const monitor = emitter({
		fields: {
			transform: 1,
			scale: 2,
			width: 2000,
			height: 1000,
			x: 20,
			y: 40,
			get_x() {
				return this.x
			},
			get_y() {
				return this.y
			},
		},
	})
	const assigned = emitter({
		fields: {
			id: 1,
			monitor,
			get_monitor() {
				return this.monitor
			},
		},
	})
	const plain_client = example_client()
	const plain = await overview_fixture(plain_client, {
		focused_client: { address: "0x2" },
		focused_workspace: { id: 2 },
		overview_scale: 200,
		workspace: assigned,
	})
	const plain_button = client_button(plain.root)
	assert.deepEqual(plain_button.cssClasses, ["client"])
	assert.equal(plain_button.widthRequest, 144)
	assert.equal(plain_button.heightRequest, 108)
	const plain_workspace = nodes(plain.root).find(
		(node) => node.type === "button" && node.props.name === "1",
	)
	assert.deepEqual(plain_workspace.cssClasses, ["workspace"])
	let dimensions = plain_workspace.css.match(
		/min-width: ([\d.]+)px; min-height: ([\d.]+)px;/,
	)
	assert.ok(dimensions)
	assert.ok(Math.abs(Number(dimensions[1]) - 90) < 0.001)
	assert.ok(Math.abs(Number(dimensions[2]) - 180) < 0.001)
	plain.flush_idles()
	const plain_fixed = plain_button.get_parent()
	assert.deepEqual(plain_fixed.positions.get(plain_button), [32, 11])

	monitor.x = 40
	monitor.emit("notify::x")
	plain.flush_idles()
	assert.deepEqual(plain_fixed.positions.get(plain_button), [29, 11])
	monitor.y = 60
	monitor.emit("notify::y")
	plain.flush_idles()
	assert.deepEqual(plain_fixed.positions.get(plain_button), [29, 7])
	monitor.scale = 4
	monitor.emit("notify::scale")
	dimensions = plain_workspace.css.match(
		/min-width: ([\d.]+)px; min-height: ([\d.]+)px;/,
	)
	assert.ok(dimensions)
	assert.ok(Math.abs(Number(dimensions[1]) - 45) < 0.001)
	assert.ok(Math.abs(Number(dimensions[2]) - 90) < 0.001)
	monitor.width = 2400
	monitor.emit("notify::width")
	dimensions = plain_workspace.css.match(
		/min-width: ([\d.]+)px; min-height: ([\d.]+)px;/,
	)
	assert.ok(dimensions)
	assert.ok(Math.abs(Number(dimensions[1]) - 45) < 0.001)
	assert.ok(Math.abs(Number(dimensions[2]) - 108) < 0.001)
	monitor.height = 1200
	monitor.emit("notify::height")
	dimensions = plain_workspace.css.match(
		/min-width: ([\d.]+)px; min-height: ([\d.]+)px;/,
	)
	assert.ok(dimensions)
	assert.ok(Math.abs(Number(dimensions[1]) - 54) < 0.001)
	assert.ok(Math.abs(Number(dimensions[2]) - 108) < 0.001)
	monitor.transform = 0
	monitor.emit("notify::transform")
	dimensions = plain_workspace.css.match(
		/min-width: ([\d.]+)px; min-height: ([\d.]+)px;/,
	)
	assert.ok(dimensions)
	assert.ok(Math.abs(Number(dimensions[1]) - 108) < 0.001)
	assert.ok(Math.abs(Number(dimensions[2]) - 54) < 0.001)
	plain.set_scale(150)
	plain.flush_idles()
	assert.deepEqual(plain_fixed.positions.get(plain_button), [22, 5])
	assert.equal(plain_button.widthRequest, 108)
	plain_client.x = 240
	plain.set_placement(1)
	plain.flush_idles()
	assert.deepEqual(plain_fixed.positions.get(plain_button), [27, 5])
	plain.cleanup()
	assert.equal(monitor.listeners.size, 0)
	assert.equal(assigned.listeners.size, 0)
})

test("overview drag icon, workspace drop and workspace click", async () => {
	const item = example_client()
	const fixture = await overview_fixture(item)
	const button = client_button(fixture.root)
	const drag = button.children.find((child) => child.type === "drag-source")
	const icons_set: unknown[][] = []
	drag.set_icon = (...args) => icons_set.push(args)
	drag.emit("drag-begin")
	const image = button.children.find((child) => child.type === "image")
	assert.deepEqual(icons_set, [[{ paints: image }, 8, 8]])

	const original = image.iconName
	item.class = "other"
	item.emit("notify::class")
	assert.notEqual(image.iconName, original)

	const workspace = nodes(fixture.root).find(
		(node) => node.type === "button" && node.props.name === "1",
	)
	const drop = workspace.children.find((child) => child.type === "drop-target")
	assert.equal(drop.props.formats, 1)
	assert.equal(drop.props.actions, 1)

	for (const value of [42, "0xzz", "", "0xdef"])
		assert.equal(drop.props.onDrop(null, value), false, String(value))
	assert.deepEqual(fixture.moves, [])
	assert.equal(drop.props.onDrop(null, "0xabc"), true)
	assert.deepEqual(fixture.moves, [[1, "0xabc"]])

	workspace.emit("clicked")
	await tick()
	assert.deepEqual(fixture.messages, [
		"dispatch hl.dsp.focus({ workspace = 1 })",
	])
	fixture.cleanup()
})

test("overview refreshes placement only when the client snapshot changes", async () => {
	const fixture = await overview_fixture()
	fixture.toggle(true)
	fixture.finish(0)
	assert.equal(fixture.refreshes(), 0)

	fixture.hyprland.clients = [
		{ address: "b", workspace: { id: 2 }, x: 1, y: 2, width: 3, height: 4 },
		{ address: "a", workspace: { id: 1 }, x: 5, y: 6, width: 7, height: 8 },
	]
	fixture.fire(0)
	fixture.finish(1)
	assert.equal(fixture.refreshes(), 1)

	fixture.hyprland.clients = [...fixture.hyprland.clients].reverse()
	fixture.fire(1)
	fixture.finish(2)
	assert.equal(fixture.refreshes(), 1)

	fixture.hyprland.clients = [
		{ address: "b", workspace: { id: 2 }, x: 1, y: 2, width: 3, height: 5 },
		{ address: "a", workspace: { id: 1 }, x: 5, y: 6, width: 7, height: 8 },
	]
	fixture.fire(2)
	fixture.finish(3)
	assert.equal(fixture.refreshes(), 2)

	fixture.toggle(false)
	fixture.cleanup()
})

test("overview warns once per failure streak and only a fresh success resets it", async (t) => {
	const warnings: unknown[][] = []
	t.mock.method(console, "warn", (...args) => {
		if (String(args[0]).startsWith("overview")) warnings.push(args)
	})
	const fixture = await overview_fixture()
	const failure = new Error("socket")
	fixture.toggle(true)
	fixture.fail(0, failure)
	assert.deepEqual(warnings, [
		["overview: Hyprland client sync failed", failure],
	])

	fixture.fire(0)
	fixture.toggle(false)
	fixture.toggle(true)
	fixture.finish(1)
	fixture.fire(1)
	fixture.fail(2, failure)
	assert.equal(warnings.length, 1)

	fixture.fire(2)
	fixture.finish(3)
	fixture.fire(3)
	fixture.fail(4, failure)
	assert.equal(warnings.length, 2)
	assert.equal(fixture.requests.length, 5)

	fixture.toggle(false)
	fixture.cleanup()
})

for (const order of ["completion first", "timer first"])
	test(`reopen retains one sync and refreshes after stale ${order}`, async () => {
		const fixture = await overview_fixture()
		fixture.toggle(true)
		assert.equal(fixture.requests.length, 1)

		fixture.toggle(false)
		fixture.toggle(true)
		assert.equal(fixture.timers.length, 1)

		if (order === "timer first") fixture.fire(0)
		fixture.hyprland.clients = [
			{
				address: "new",
				workspace: { id: 1 },
				x: 1,
				y: 1,
				width: 10,
				height: 10,
			},
		]
		fixture.finish(0)
		assert.equal(fixture.refreshes(), 0)
		assert.equal(fixture.requests.length, 1)
		if (order === "completion first") fixture.fire(0)
		else fixture.fire(1)
		assert.equal(fixture.requests.length, 2)

		fixture.finish(1)
		assert.equal(fixture.refreshes(), 1)
		assert.equal(fixture.timers.filter((timer) => !timer.cancelled).length, 1)

		fixture.toggle(false)
		fixture.cleanup()
	})

test("closed overview ignores stale completion and canceled timer", async () => {
	const fixture = await overview_fixture()
	fixture.toggle(true)
	fixture.toggle(false)
	fixture.hyprland.clients = [
		{ address: "a", workspace: { id: 1 }, x: 1, y: 2, width: 3, height: 4 },
	]
	fixture.finish(0)
	assert.equal(fixture.refreshes(), 0)
	assert.equal(fixture.requests.length, 1)

	fixture.toggle(true)
	fixture.finish(1)
	assert.equal(fixture.refreshes(), 1)
	assert.equal(fixture.timers.length, 1)
	assert.equal(fixture.timers[0].cancelled, false)
	fixture.toggle(false)
	assert.equal(fixture.timers[0].cancelled, true)

	fixture.hyprland.clients = [
		{ address: "b", workspace: { id: 2 }, x: 5, y: 6, width: 7, height: 8 },
	]
	fixture.timers[0].callback()
	assert.equal(fixture.requests.length, 2)
	assert.equal(fixture.refreshes(), 1)
	assert.equal(fixture.timers.filter((timer) => !timer.cancelled).length, 0)

	fixture.toggle(true)
	assert.equal(fixture.requests.length, 3)
	fixture.finish(2)
	assert.equal(fixture.refreshes(), 2)
	fixture.cleanup()
})
