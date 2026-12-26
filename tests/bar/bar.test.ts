import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import {
	create_jsx,
	emitter,
	gnim,
	load_style_metrics,
	mount,
	nodes,
	capture_idle,
	run_idles,
	type fake_idle,
	make as make_node,
} from "../helpers.ts"

test("battery status uses device state and preserves whole percentages", async () => {
	const battery = emitter({
		fields: {
			percentage: 0.29,
			isPresent: true,
			batteryIconName: "battery",
			state: 4,
			timeToEmpty: 120,
			timeToFull: 30,
		},
	})
	const states = {
		FULLY_CHARGED: 4,
		DISCHARGING: 2,
		PENDING_CHARGE: 5,
		CHARGING: 1,
	}

	let child
	const { Battery } = await load_module(
		"widget/Bar/components/Buttons/Battery.tsx",
		{
			ags: {
				...gnim,
			},
			"ags/gtk4": {
				Gtk: {
					Orientation: { VERTICAL: 1 },
					ProgressBar: "progress",
				},
			},
			"ags/gtk4/jsx-runtime": create_jsx(),
			"gi://AstalBattery": {
				default: { State: states, get_default: () => battery },
			},
			"$shell/options": { scaled: (value) => value },
			"$lib/time": {
				seconds_per_minute: 60,
				seconds_per_hour: 3600,
				seconds_per_day: 86_400,
			},
			"widget/shared/animated_popover": {
				create_animated_popover: () => ({
					dispose() {},
					popover: { set_parent() {} },
					revealer: {
						set_child(value) {
							child = value
						},
					},
				}),
			},
			"../PanelButton": { PanelButton: (props) => make_node("panel", props) },
		},
	)

	const { tree: button, dispose } = mount(() => Battery())
	const status = nodes(child, "label")[0]
	assert.equal(status.label, "Fully charged")
	assert.equal(nodes(button, "label")[0].label, "29%")

	battery.percentage = 1
	battery.state = 2
	battery.emit("notify::state")
	assert.equal(status.label, "2 min remaining")

	battery.state = 5
	battery.emit("notify::state")
	assert.equal(status.label, "Pending charge")
	dispose()
})

async function bar_fixture({ position = "top-center", realized = false } = {}) {
	const [position_option, set_position] = gnim.createState(position)
	const [transparent_option, set_transparent] = gnim.createState(false)
	const [corners, set_corners] = gnim.createState(50)
	const [roundness] = gnim.createState(12)
	const [gaps] = gnim.createState(2.4)
	const [padding] = gnim.createState(8)
	const [location, set_location] = gnim.createState("dock")
	const screen_capture = emitter({
		fields: {
			recording: false,
			timer: 5,
			stop_recording: () => stop_result,
		},
	})

	const idles: fake_idle[] = []
	const schedule_idle = capture_idle(idles)
	const zones: number[] = []
	const thicknesses: number[] = []
	const regions: object[] = []
	const released: unknown[] = []
	const handlers = new Map<number, { target: string; event: string; fn }>()
	let serial = 0
	let root
	let stop_result = result.ok(undefined)

	const connectable = (target: string) => ({
		connect(event, fn) {
			handlers.set(++serial, { target, event, fn })
			return serial
		},
		disconnect(id) {
			handlers.delete(id)
		},
	})

	const surface = {
		...connectable("surface"),
		get_width: () => 1920,
		get_height: () => 300,
		set_input_region: (region) => regions.push(region.rectangles),
	}
	let surface_ready = true

	const make = (type, props: Record<string, any> = {}, raw = props) => {
		const node: Record<string, any> = make_node(type, props)
		if (type === "window") {
			Object.assign(node, connectable("window"), {
				get_surface: () => (surface_ready ? surface : null),
				get_realized: () => realized,
			})
			root = node
		}
		if (raw.class === "panel") node.measure = () => [30, 40]
		return node
	}
	const jsx = create_jsx(make)

	const button = (name: string) => () => make(name)
	const { Bar } = await load_module("widget/Bar/index.tsx", {
		"style/runtime_css": await load_style_metrics(),
		ags: gnim,
		"ags/gtk4": {
			Astal: {
				WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
				Layer: { TOP: 3 },
			},
			Gdk: {},
			Gtk: {
				Align: { CENTER: 3, START: 1, END: 2 },
				Orientation: { VERTICAL: 1 },
				Overflow: { HIDDEN: 1 },
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"$lib/time": {
			debounce: (delay, callback) => {
				assert.equal(delay, 0)
				let pending: fake_idle | null = null
				return {
					call() {
						pending?.cancel()
						pending = schedule_idle(() => {
							pending = null
							callback()
						})
					},
					cancel() {
						pending?.cancel()
						pending = null
					},
				}
			},
			format_clock: (value) => `clock ${value}`,
		},
		cairo: {
			default: {
				Region: class {
					rectangles: object[] = []

					unionRectangle(rectangle) {
						this.rectangles.push(rectangle)
					}
				},
			},
		},
		"gi://Gtk4LayerShell": {
			default: {
				set_exclusive_zone: (window, zone) => {
					assert.equal(window, root)
					zones.push(zone)
				},
			},
		},
		"widget/shared/PopupWindow": {
			set_bar_thickness: (thickness: number) => thicknesses.push(thickness),
		},
		"./components/DateMenu": { DateMenu: { Button: button("datemenu") } },
		"./components/Buttons/Battery": { Battery: button("battery") },
		"./components/Buttons/ColorPicker": { ColorPicker: button("colorpicker") },
		"./components/Buttons/MediaIndicator": {
			MediaIndicator: button("media"),
		},
		"./components/Buttons/SystemTray": { SystemTray: button("tray") },
		"./components/Buttons/WindowList": { WindowList: button("windows") },
		"./components/PanelButton": {
			PanelButton: (props) => jsx.jsx("panel-button", props),
		},
		"./components/Launcher": { Launcher: { Button: button("launcher") } },
		"./components/Overview": { Overview: { Button: button("overview") } },
		"./components/Notifications": {
			Notifications: { Button: button("notifications") },
		},
		"./components/QuickSettings": {
			QuickSettings: { Button: button("quicksettings") },
		},
		"widget/PowerMenu": { PowerMenu: { Button: button("powermenu") } },
		"$shell/options": {
			bar_on_top: (position: string) => position === "top-center",
			default: {
				bar: {
					transparent: transparent_option,
					position: position_option,
					corners,
				},
				theme: { padding, roundness },
				hyprland: { gaps },
				taskbar: { location },
			},
		},
		"$lib/windowing": {
			schedule_monitor_window_release: (window) => released.push(window),
			create_monitor_fullscreen: () => gnim.createState(false)[0],
		},
		"$service/screen_capture": {
			screen_capture,
		},
	})

	const mounted = mount(() => Bar({ gdkmonitor: {} }))
	return {
		root,
		zones,
		thicknesses,
		regions,
		released,
		idles,
		handlers,
		set_position,
		set_transparent,
		set_corners,
		set_location,
		set_stop_result: (value) => {
			stop_result = value
		},
		realize: () => {
			realized = true
			for (const handler of [...handlers.values()])
				if (handler.target === "window" && handler.event === "realize")
					handler.fn()
		},
		layout: () => {
			for (const handler of [...handlers.values()])
				if (handler.target === "surface" && handler.event === "layout")
					handler.fn()
		},
		set_surface_ready: (value) => {
			surface_ready = value
		},
		run_idle: () => run_idles(idles),
		cleanup: mounted.dispose,
	}
}

function corner(root, edge: string) {
	return nodes(root).find((node) => node.cssClasses?.includes(edge))
}

test("the bar anchors, aligns and shows the corner on its configured edge", async () => {
	const fixture = await bar_fixture()
	assert.equal(fixture.root.anchor, 1 | 4 | 8)
	assert.equal(fixture.root.props.layer, 3)
	assert.equal(fixture.root.props.name, "bar")
	assert.equal(fixture.root.visible, true)
	assert.equal(fixture.root.class, "bar")

	const content = fixture.root.children[0]
	assert.equal(content.valign, 1)
	assert.equal(corner(fixture.root, "top-center").visible, true)
	assert.equal(corner(fixture.root, "bottom-center").visible, false)
	assert.equal(
		corner(fixture.root, "top-center").class,
		"screen-corner corners top-center",
	)

	fixture.set_position("bottom-center")
	assert.equal(fixture.root.anchor, 2 | 4 | 8)
	assert.equal(content.valign, 2)
	assert.equal(corner(fixture.root, "top-center").visible, false)
	assert.equal(corner(fixture.root, "bottom-center").visible, true)

	fixture.set_transparent(true)
	assert.equal(fixture.root.class, "bar transparent")
	assert.equal(corner(fixture.root, "bottom-center").visible, false)

	fixture.set_corners(27)
	assert.equal(
		corner(fixture.root, "bottom-center").class,
		"screen-corner flat bottom-center",
	)

	fixture.set_corners(28)
	assert.equal(
		corner(fixture.root, "bottom-center").class,
		"screen-corner corners bottom-center",
	)
	assert.deepEqual(nodes(fixture.root, "windows"), [])
	fixture.set_location("bar")
	assert.equal(nodes(fixture.root, "windows").length, 1)
	fixture.set_location("dock")
	assert.deepEqual(nodes(fixture.root, "windows"), [])
	fixture.cleanup()
})

test("the panel reserves its height and takes input only over the panel", async () => {
	const fixture = await bar_fixture()
	fixture.layout()
	assert.deepEqual(fixture.zones, [])

	fixture.realize()
	assert.deepEqual(fixture.zones, [40])
	assert.deepEqual(fixture.thicknesses, [40])
	assert.deepEqual(fixture.regions, [[{ x: 0, y: 0, width: 1920, height: 40 }]])

	fixture.layout()
	assert.deepEqual(fixture.zones, [40, 40])
	fixture.set_position("bottom-center")
	fixture.set_position("top-center")
	fixture.set_position("bottom-center")
	assert.equal(fixture.idles.filter((timer) => !timer.cancelled).length, 1)

	fixture.run_idle()
	assert.deepEqual(fixture.zones, [40, 40, 0, 40])
	assert.deepEqual(fixture.regions.at(-1), [
		{ x: 0, y: 260, width: 1920, height: 40 },
	])

	fixture.realize()
	assert.deepEqual(fixture.zones, [40, 40, 0, 40])

	fixture.set_surface_ready(false)
	fixture.layout()
	fixture.set_position("top-center")
	fixture.run_idle()
	assert.deepEqual(fixture.zones, [40, 40, 0, 40, 0])

	fixture.cleanup()
	assert.equal(fixture.handlers.size, 0)
	assert.deepEqual(fixture.released, [fixture.root])
	const idles_before = fixture.idles.length
	fixture.set_position("bottom-center")
	assert.equal(fixture.idles.length, idles_before)
})

test("an already realized window hooks its surface at once and cleanup cancels a pending reposition", async () => {
	const fixture = await bar_fixture({
		position: "bottom-center",
		realized: true,
	})
	assert.deepEqual(fixture.regions, [
		[{ x: 0, y: 260, width: 1920, height: 40 }],
	])
	fixture.set_position("top-center")
	fixture.cleanup()
	assert.equal(fixture.idles.filter((timer) => !timer.cancelled).length, 0)
	assert.deepEqual(fixture.zones, [40])
})

test("the recording indicator stops the recorder and logs a failure", async (t) => {
	const errors: unknown[][] = []
	t.mock.method(console, "error", (...args) => {
		if (String(args[0]).startsWith("bar")) errors.push(args)
	})

	const fixture = await bar_fixture()
	const recorder = nodes(fixture.root).find((node) =>
		node.cssClasses?.includes("recorder"),
	)!
	assert.equal(recorder.type, "panel-button")
	assert.equal(recorder.visible, false)

	const [label] = nodes(recorder, "label")
	assert.equal(label.label, "clock 5 ")

	recorder.emit("clicked")
	assert.deepEqual(errors, [])

	const failure = new Error("busy")
	fixture.set_stop_result(result.err(failure))
	recorder.emit("clicked")
	assert.deepEqual(errors, [
		["bar.recording: Failed to stop recording", failure],
	])
	fixture.cleanup()
})
