import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import {
	capture_timer,
	available,
	has_gtk_test_tools,
	create_jsx,
	emitter,
	gnim,
	make,
	mount,
	nodes,
	measure_component,
	revealer_transitions,
	type fake_timer,
} from "../helpers.ts"

test(
	"datetime alone determines both equal halves and height under native GTK",
	{ skip: !has_gtk_test_tools() || !available("ags") },
	() => {
		const { initial, overflow, grown_font, grown_calendar, render } =
			measure_component(
				"DateMenu",
				["$lib/windowing", "$lib/time"],
				`export const create_popup_position = (position) => position
export const Notifications = {
    pending_count: createState(0)[0],
    NotificationList: () => jsx(Gtk.Label, { label: "Notifications" }),
    animate_dismiss_all() {},
}
export const on_window_toggle = () => () => {}
export const interval = () => ({ cancel() {} })
export default {
    bar: { position: createState("top-center")[0], date: { format: createState("%a")[0] } },
    datemenu: { position: createState("center")[0] },
    transition: { duration: 0 },
}
`,
				`const { window, dispose } = mount()
const outer = window.get_child()
const columns = outer.get_first_child()
const notifications = columns.get_first_child()
const date = columns.get_last_child()
const scroll = notifications.get_last_child()
const scrolled = scroll.get_child()
const contents = scrolled instanceof Gtk.Viewport ? scrolled.get_child() : scrolled
const css = new Gtk.CssProvider()
const rule = "box.datemenu { padding: 8px; border: 1px solid black; }"
css.load_from_string(rule)
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
    Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
window.present()
const context = GLib.MainContext.default()
function flush() { while (context.pending()) context.iteration(false) }
flush()
function sizes() {
    const width = outer.measure(Gtk.Orientation.HORIZONTAL, -1)[1]
    const height = outer.measure(Gtk.Orientation.VERTICAL, width)[1]
    window.set_default_size(width, height)
    const loop = new GLib.MainLoop(null, false)
    const deadline = GLib.get_monotonic_time() + 5000000
    let configured = false
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
        configured = window.get_width() >= width && window.get_height() >= height &&
            columns.get_width() >= columns.measure(Gtk.Orientation.HORIZONTAL, -1)[0] &&
            columns.get_height() >= columns.measure(Gtk.Orientation.VERTICAL, columns.get_width())[0]
        if (configured || GLib.get_monotonic_time() >= deadline) {
            loop.quit()
            return GLib.SOURCE_REMOVE
        }
        return GLib.SOURCE_CONTINUE
    })
    loop.run()
    if (!configured) throw new Error("Window did not configure to " + width + "x" + height)
    return { width, height, column_width: columns.get_width(), column_height: columns.get_height(),
        left: notifications.get_width(), right: date.get_width(),
        left_height: notifications.get_height(), right_height: date.get_height() }
}
const initial = sizes()
contents.append(new Gtk.Label({ label: "Large text ".repeat(200), wrap: true }))
contents.append(new Gtk.DrawingArea({ content_height: 1400 }))
const overflow = sizes()
const clock = date.get_first_child().get_first_child()
clock.set_markup("<span size='128000'>12:45</span>")
const grown_font = sizes()
const calendar = date.get_last_child().get_first_child()
calendar.set_size_request(grown_font.right + 100, grown_font.height + 100)
const grown_calendar = sizes()
function render_nodes(widget) {
    const snapshot = new Gtk.Snapshot()
    Gtk.WidgetPaintable.new(widget).snapshot(snapshot, widget.get_width(), widget.get_height())
    const node = snapshot.to_node()
    const types = []
    function visit(current) {
        if (!current) return
        types.push(current.get_node_type())
        if (typeof current.get_n_children === "function") {
            for (let i = 0; i < current.get_n_children(); i++) visit(current.get_child(i))
        } else if (typeof current.get_child === "function") visit(current.get_child())
    }
    visit(node)
    return { nodes: types.length, text: types.filter(type => type === Gsk.RenderNodeType.TEXT_NODE).length }
}
const render = { outer: render_nodes(outer), columns: render_nodes(columns), notifications: render_nodes(notifications),
    date: render_nodes(date) }
print(JSON.stringify({ initial, overflow, grown_font, grown_calendar, render }))
outer.remove(columns)
if (columns.get_first_child() !== null) throw new Error("DateMenu children survived unparenting")
dispose()
window.destroy()
`,
			)

		for (const size of [initial, overflow, grown_font, grown_calendar]) {
			assert.equal(size.left, size.right)
			assert.equal(size.left + size.right < size.width, true)
			assert.equal(size.left_height, size.column_height)
			assert.equal(size.right_height, size.column_height)
		}
		assert.deepEqual(
			[overflow.width, overflow.height],
			[initial.width, initial.height],
		)
		assert.ok(grown_font.width > initial.width)
		assert.ok(grown_font.height > initial.height)
		assert.ok(grown_calendar.width > grown_font.width)
		assert.ok(grown_calendar.height > grown_font.height)
		assert.ok(render.date.text > 0 && render.notifications.text > 0)
		assert.ok(
			render.columns.text >= render.date.text + render.notifications.text,
		)
		assert.ok(render.outer.text >= render.columns.text)
	},
)

async function datemenu_fixture() {
	let day = 1
	let toggle: ((visible: boolean) => void) | null = null
	let uptime_text = "3725.4 9000.1"
	let dismiss_all = 0
	const intervals: fake_timer[] = []
	const [count, set_count] = gnim.createState(0)
	const [bar_position, set_bar_position] = gnim.createState("top-center")
	const [popup_position, set_popup_position] = gnim.createState("center")
	const options = {
		bar: {
			position: bar_position,
			date: { format: gnim.createState("%a")[0] },
		},
		datemenu: { position: popup_position },
		transition: { duration: 0 },
	}
	const gtk = {
		Align: { START: 1, END: 2, CENTER: 3 },
		PolicyType: { NEVER: 2 },
		Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
		RevealerTransitionType: revealer_transitions,
		EventControllerKey: "key",
		GestureClick: "click",
		Revealer: "revealer",
		Separator: "separator",
		ScrolledWindow: "scrolled",
		Calendar: "calendar",
		Widget: class {
			type = "columns"
			children: any[] = []
			props = { children: this.children }
			notifications: any
			date: any
			separator: any
			parent: any
			connections = emitter()

			connect(name, callback) {
				return this.connections.connect(name, callback)
			}

			set_parent(parent) {
				this.parent = parent
				parent.children.push(this)
			}

			get_parent() {
				return this.parent
			}

			get_first_child() {
				return this.children[0]
			}
		},
	}
	class Window {
		static $gtype = "window"
		props: Record<string, any> = {}
		visible = false
		requested_visible = false
		revealer: any

		show() {
			this.vfunc_show()
		}

		hide() {
			this.vfunc_hide()
		}

		vfunc_show() {
			this.visible = true
		}

		vfunc_hide() {
			this.visible = false
		}

		get_visible() {
			return this.visible
		}

		notify() {}
	}
	const astal = {
		Window,
		WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
		Keymode: { ON_DEMAND: 2 },
		Exclusivity: { IGNORE: 2 },
		Layer: { TOP: 2, OVERLAY: 3 },
	}
	const host = (type, props) => {
		if (type.prototype instanceof Window) {
			const window = new type()
			window.visible = props.visible
			return Object.assign(window, { type: "window" })
		}
		return Object.assign(make(type, props), {
			set_parent(this: Record<string, any>, parent) {
				this.parent = parent
				parent.children.push(this)
			},
		})
	}
	const jsx = create_jsx(host)
	const imports = {
		ags: gnim,
		"ags/gtk4": { Gtk: gtk, Astal: astal, Gdk: { KEY_Escape: 27 } },
		"ags/gtk4/jsx-runtime": jsx,
		"ags/gobject": { default: { registerClass: (type) => type } },
		"gi://Graphene": {
			default: {
				Point: class {
					constructor(_position: object) {}
				},
			},
		},
		"$shell/options": {
			default: options,
			bar_on_top: (position: string) => position.startsWith("top-"),
		},
	}
	const ui = await load_module("lib/gtk.ts", {
		ags: {},
		"ags/gtk4": { Gtk: gtk },
		"gi://Pango": { default: {} },
	})
	const popup = await load_module("widget/shared/PopupWindow.tsx", {
		...imports,
		"$lib/app": { default: {} },
		"$lib/gtk": ui,
	})
	const { DateMenu } = await load_module(
		"widget/Bar/components/DateMenu/index.tsx",
		{
			...imports,
			"$lib/app": { default: {} },
			"ags/time": {
				createPoll: () =>
					gnim.createState({ format: (pattern) => `formatted ${pattern}` })[0],
			},
			"ags/file": {
				readFile: (path) => {
					assert.equal(path, "/proc/uptime")
					if (uptime_text === "throw") throw new Error("denied")
					return uptime_text
				},
			},
			"gi://GLib": {
				default: {
					DateTime: { new_now_local: () => ({ format: () => String(day) }) },
				},
			},
			"gi://Gsk": { default: {} },
			"widget/shared/Placeholder": {
				Placeholder: (props) => jsx.jsx("placeholder", props),
			},
			"widget/shared/PopupWindow": popup,
			"../Notifications": {
				Notifications: {
					pending_count: count,
					NotificationList: (props) => jsx.jsx("list", props),
					animate_dismiss_all: () => dismiss_all++,
				},
			},
			"../PanelButton": {
				PanelButton: (props) => jsx.jsx("panel-button", props),
			},
			"$lib/windowing": {
				on_window_toggle: (name, callback) => {
					assert.equal(name, "datemenu")
					toggle = callback
					return () => {
						toggle = null
					}
				},
			},
			"$lib/time": {
				interval: (ms, callback) => {
					const timer = capture_timer(intervals)(ms, callback)
					callback()
					return timer
				},
			},
		},
	)
	return {
		DateMenu,
		intervals,
		set_count,
		set_bar_position,
		set_popup_position,
		set_uptime: (text: string) => (uptime_text = text),
		next_day: () => day++,
		toggle: (visible: boolean) => toggle?.(visible),
		toggled: () => toggle !== null,
		dismiss_all: () => dismiss_all,
	}
}

test("default center follows the bar edge, not the screen center", async () => {
	const fixture = await datemenu_fixture()
	const mounted = mount(() => fixture.DateMenu.Window())
	const revealer = nodes(mounted.tree, "revealer")[0]
	assert.ok(revealer)
	const layouts = [
		["top-center", "center", 1, 3, revealer_transitions.SLIDE_DOWN],
		["top-center", "bottom-right", 1, 2, revealer_transitions.SLIDE_DOWN],
		["bottom-center", "center", 2, 3, revealer_transitions.SLIDE_UP],
		["bottom-center", "top-left", 2, 1, revealer_transitions.SLIDE_UP],
	]
	for (const [bar, popup, valign, halign, transition] of layouts) {
		fixture.set_bar_position(bar)
		fixture.set_popup_position(popup)
		assert.equal(revealer.valign, valign)
		assert.equal(revealer.halign, halign)
		assert.equal(revealer.transitionType, transition)
	}
	mounted.dispose()
})

test("the calendar follows today across midnight only while today is selected", async () => {
	const fixture = await datemenu_fixture()
	const mounted = mount(() => fixture.DateMenu.Window())
	const columns = nodes(mounted.tree).find((node) => node.date)
	const calendar = nodes(columns.date, "calendar")[0]
	let selected = "1"
	const updates: string[] = []
	calendar.get_date = () => ({ format: () => selected })
	calendar.select_day = (date) => {
		selected = date.format("%F")
		updates.push(selected)
	}
	calendar.emit("map")
	assert.deepEqual(updates, [])
	fixture.next_day()
	calendar.emit("map")
	assert.deepEqual(updates, ["2"])

	selected = "20"
	fixture.next_day()
	calendar.emit("map")
	assert.equal(selected, "20")
	selected = "3"
	fixture.next_day()
	calendar.emit("map")
	assert.deepEqual(updates, ["2", "4"])
	mounted.dispose()
})

test("the date menu shows the clock and uptime only while open and clears notifications", async (t) => {
	const errors: unknown[][] = []
	t.mock.method(console, "error", (...args) => {
		if (String(args[0]).startsWith("datemenu")) errors.push(args)
	})
	const fixture = await datemenu_fixture()
	const button = mount(() => fixture.DateMenu.Button())
	assert.equal(button.tree.target_window, "datemenu")
	assert.equal(nodes(button.tree, "label")[0].label, "formatted %a")

	const mounted = mount(() => fixture.DateMenu.Window())
	const window = mounted.tree
	assert.equal(fixture.intervals.length, 0)
	assert.equal(window.name, "datemenu")
	assert.equal(window.exclusivity, 2)
	const columns = nodes(window).find((node) => node.notifications && node.date)
	assert.ok(columns)
	const all = nodes([columns.notifications, columns.date])
	const clock = all.find((node) => node.cssClasses?.includes("clock"))
	const uptime = all.find((node) => node.cssClasses?.includes("uptime"))
	assert.equal(clock.label, "")
	assert.equal(uptime.label, "uptime: 0:00")

	fixture.toggle(true)
	assert.equal(clock.label, "formatted %H:%M")
	assert.equal(uptime.label, "uptime: 1:02")
	assert.deepEqual(
		fixture.intervals.map((timer) => [timer.ms, timer.cancelled]),
		[[60_000, false]],
	)

	fixture.set_uptime("36065.0 1")
	fixture.intervals[0].callback()
	assert.equal(uptime.label, "uptime: 10:01")

	fixture.set_uptime("garbage")
	fixture.intervals[0].callback()
	assert.equal(uptime.label, "uptime: 10:01")
	assert.deepEqual(errors, [])

	fixture.set_uptime("throw")
	fixture.intervals[0].callback()
	assert.equal(errors.length, 1)
	assert.equal(errors[0][0], "datemenu.uptime: Failed to read uptime")
	assert.equal(uptime.label, "uptime: 10:01")

	fixture.toggle(false)
	assert.equal(clock.label, "")
	assert.deepEqual(
		fixture.intervals.map((timer) => timer.cancelled),
		[true],
	)

	const clear = all.find((node) => node.type === "button")
	const trash = nodes(clear).find((node) => node.type === "image")
	const placeholder = all.find((node) => node.type === "revealer")
	assert.equal(clear.sensitive, false)
	assert.equal(trash.iconName, "user-trash-symbolic")
	assert.equal(placeholder.revealChild, true)

	fixture.set_count(2)
	assert.equal(clear.sensitive, true)
	assert.equal(trash.iconName, "user-trash-full-symbolic")
	assert.equal(placeholder.revealChild, false)

	clear.emit("clicked")
	assert.equal(fixture.dismiss_all(), 1)
	const list = all.find((node) => node.type === "list")
	assert.equal(list.persistent, true)
	assert.equal(list.cssClasses, undefined)

	fixture.toggle(true)
	mounted.dispose()
	button.dispose()
	assert.equal(fixture.intervals.at(-1)?.cancelled, true)
	assert.equal(fixture.toggled(), false)
})
