import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
	create_jsx,
	gnim,
	gobject_registration,
	mount,
	nodes,
	revealer_transitions,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

function fake_revealer(log: string[], mapped = true) {
	let reveal = false
	let revealed = false
	return {
		set_reveal_child: (value) => {
			reveal = value
			log.push(`reveal:${value}`)
		},
		get_reveal_child: () => reveal,
		get_child_revealed: () => revealed,
		set_child_revealed: (value) => {
			revealed = value
		},
		get_mapped: () => mapped,
		compute_bounds: () => [
			true,
			{
				contains_point: ({ x, y }) => x >= 10 && x <= 20 && y >= 10 && y <= 20,
			},
		],
	}
}

const ui = await load_module("lib/gtk.ts", {
	ags: {},
	"ags/gtk4": { Gtk: {} },
	"gi://Pango": { default: {} },
})

async function popup_fixture(t: TestContext) {
	const log: string[] = []
	const roots: { dispose: () => void }[] = []
	t.after(() => {
		for (const root of roots) root.dispose()
	})
	let revealer_mapped = true
	let probe_before_mount = false
	let closed_before_mount = false
	let click_before_mount: any

	class Window {
		static $gtype = "window"
		visible = false
		props: Record<string, any> = {}

		show() {
			log.push("show")
			if (!this.visible) this.vfunc_show()
		}

		hide() {
			log.push("hide")
			if (this.visible) this.vfunc_hide()
		}

		vfunc_show() {
			this.visible = true
			log.push("super.show")
		}

		vfunc_hide() {
			this.visible = false
			log.push("super.hide")
		}

		get_visible() {
			return this.visible
		}

		notify(name: string) {
			log.push(`notify:${name}`)
		}
	}
	const windows = new Map<string, Window>()

	const jsx = create_jsx((type, props: Record<string, any>) => {
		if (type.prototype instanceof Window) {
			const window = new type()
			window.visible = props.visible
			if (probe_before_mount) {
				const before = log.length
				click_before_mount.emit("pressed", 1, 50, 50)
				closed_before_mount = log.length !== before
			}
			return window
		}
		if (type === "click") {
			click_before_mount = { type, props }
			return click_before_mount
		}
		if (type === "revealer")
			return Object.assign({ type, props }, fake_revealer(log, revealer_mapped))
		return { type, props }
	})

	const [bar_position, set_bar_position] = gnim.createState("top-center")
	const module = await load_module("widget/shared/PopupWindow.tsx", {
		"$lib/app": {
			default: { get_window: (name: string) => windows.get(name) },
		},
		ags: {
			createComputed: gnim.createComputed,
			createState: gnim.createState,
			onCleanup: gnim.onCleanup,
			onMount: gnim.onMount,
		},
		"ags/gtk4": {
			Astal: {
				Window,
				WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
				Keymode: { ON_DEMAND: 2 },
				Exclusivity: { IGNORE: 2 },
				Layer: { TOP: 2, OVERLAY: 3 },
			},
			Gdk: { KEY_Escape: 27 },
			Gtk: {
				Align: { START: 1, END: 2, CENTER: 3 },
				RevealerTransitionType: revealer_transitions,
				EventControllerKey: "key",
				GestureClick: "click",
				Revealer: "revealer",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"ags/gobject": gobject_registration,
		"gi://Graphene": {
			default: {
				Point: class {
					x: number
					y: number

					constructor({ x, y }) {
						this.x = x
						this.y = y
					}
				},
			},
		},
		"$lib/gtk": ui,
		"$shell/options": {
			bar_on_top: (position: string) => position === "top-center",
			default: {
				transition: { duration: gnim.createState(200)[0] },
				bar: { position: bar_position },
			},
		},
	})

	function render(
		props: Record<string, any> = {},
		mapped = true,
		probe = false,
	) {
		revealer_mapped = mapped
		probe_before_mount = probe
		closed_before_mount = false
		const root = mount(() =>
			module.PopupWindow({
				name: "popup",
				children: "content",
				...props,
			}),
		)
		roots.push(root)
		const window = root.tree
		const revealer_node = nodes(window, "revealer")[0]
		return {
			...root,
			closed_before_mount,
			window,
			key: nodes(window, "key")[0],
			click: nodes(window, "click")[0],
			revealer_node,
		}
	}
	return { module, render, log, set_bar_position, windows }
}

test("toggle window opens, hides and reverses popup collapse", async (t) => {
	const fixture = await popup_fixture(t)
	const popup = fixture.render({ visible: true })
	const revealer = popup.revealer_node
	popup.window.requested_visible = true
	fixture.windows.set("popup", popup.window)
	fixture.module.toggle_window(undefined)
	fixture.module.toggle_window("missing")
	assert.equal(popup.window.visible, true)

	fixture.module.toggle_window("popup")
	assert.equal(popup.window.requested_visible, false)
	assert.equal(popup.window.visible, true)
	fixture.module.toggle_window("popup")
	assert.equal(popup.window.requested_visible, true)
	assert.equal(revealer.get_reveal_child(), true)

	fixture.module.toggle_window("popup")
	popup.revealer_node.emit("notify::child-revealed")
	assert.equal(popup.window.visible, false)
	fixture.module.toggle_window("popup")
	assert.equal(popup.window.visible, true)
})

test("window class, defaults and alignment follow name and layout", async (t) => {
	const fixture = await popup_fixture(t)
	const plain = fixture.render()
	assert.equal(plain.window.name, "popup")
	assert.deepEqual(plain.window.cssClasses, ["popup-window", "popup"])
	assert.equal(plain.window.visible, false)
	assert.equal(plain.window.keymode, 2)
	assert.equal(plain.window.anchor, 15)
	assert.equal(plain.window.exclusivity, 2)
	assert.equal(plain.window.layer, 2)
	assert.equal(plain.window.decorated, false)
	assert.equal(
		plain.revealer_node.transitionType,
		revealer_transitions.CROSSFADE,
	)
	assert.equal(plain.revealer_node.halign, 3)

	const named = fixture.render({
		name: "launcher",
		layout: "top-right",
	})
	assert.deepEqual(named.window.cssClasses, ["popup-window", "launcher"])
	assert.equal(named.revealer_node.halign, 2)
	assert.equal(named.revealer_node.valign, 1)
	assert.equal(
		named.revealer_node.transitionType,
		revealer_transitions.SLIDE_DOWN,
	)

	const overridden = fixture.render({
		name: "other",
		transition_type: revealer_transitions.SLIDE_LEFT,
	})
	assert.deepEqual(overridden.window.cssClasses, ["popup-window", "other"])
	assert.equal(
		overridden.revealer_node.transitionType,
		revealer_transitions.SLIDE_LEFT,
	)

	const [layout, set_layout] = gnim.createState("bottom-left")
	const live = fixture.render({ layout })
	assert.equal(live.revealer_node.valign, 2)

	set_layout("center-left")
	assert.equal(live.revealer_node.valign, 3)
	assert.equal(
		live.revealer_node.transitionType,
		revealer_transitions.SLIDE_RIGHT,
	)

	set_layout("nonsense")
	assert.equal(
		live.revealer_node.transitionType,
		revealer_transitions.CROSSFADE,
	)
})

test("popup position follows the bar edge and the popup alignment", async (t) => {
	const fixture = await popup_fixture(t)
	const [popup, set_popup] = gnim.createState("center-left")
	const position = fixture.module.create_popup_position(popup)
	assert.equal(position(), "top-left")

	fixture.set_bar_position("bottom-center")
	assert.equal(position(), "bottom-left")

	set_popup("center-right")
	assert.equal(position(), "bottom-right")
})

test("an accessor visibility starts from its value and drives the requested state", async (t) => {
	const fixture = await popup_fixture(t)
	const [visible, set_visible] = gnim.createState(true)
	const popup = fixture.render({ visible })
	assert.equal(popup.window.visible, true)
	const revealer = popup.revealer_node
	assert.deepEqual(fixture.log, ["reveal:true"])

	fixture.log.length = 0
	set_visible(false)
	assert.equal(popup.window.requested_visible, false)
	assert.deepEqual(fixture.log, ["hide", "reveal:false"])

	fixture.log.length = 0
	set_visible(true)
	assert.equal(popup.window.requested_visible, true)
	assert.deepEqual(fixture.log, ["show", "reveal:true"])
	assert.equal(revealer.get_reveal_child(), true)

	popup.dispose()
	fixture.log.length = 0
	set_visible(false)
	assert.deepEqual(fixture.log, [])
})

test("hiding waits for the revealer and finishes once it has collapsed", async (t) => {
	const fixture = await popup_fixture(t)
	const popup = fixture.render({ visible: true })
	const revealer = popup.revealer_node
	fixture.log.length = 0
	popup.window.hide()
	assert.deepEqual(fixture.log, ["hide", "reveal:false"])
	assert.equal(popup.window.visible, true)

	popup.revealer_node.emit("notify::child-revealed")
	assert.deepEqual(fixture.log.slice(2), ["super.hide", "notify:visible"])

	fixture.log.length = 0
	popup.window.visible = true
	popup.window.requested_visible = true
	popup.revealer_node.emit("notify::child-revealed")
	revealer.set_reveal_child(true)
	popup.window.requested_visible = false
	popup.revealer_node.emit("notify::child-revealed")
	revealer.set_reveal_child(false)
	revealer.set_child_revealed(true)
	popup.revealer_node.emit("notify::child-revealed")
	assert.deepEqual(fixture.log, ["reveal:true", "reveal:false"])
})

test("hiding an unmapped or missing revealer completes at once", async (t) => {
	const fixture = await popup_fixture(t)
	const bare = fixture.render({ visible: true })
	bare.window.revealer = undefined
	fixture.log.length = 0
	bare.window.hide()
	assert.deepEqual(fixture.log, ["hide", "super.hide", "notify:visible"])

	const unmapped = fixture.render({ visible: true }, false)
	fixture.log.length = 0
	unmapped.window.hide()
	assert.deepEqual(fixture.log, [
		"hide",
		"reveal:false",
		"super.hide",
		"notify:visible",
	])
})

test("a hidden window mounts without revealing and reveals when shown", async (t) => {
	const fixture = await popup_fixture(t)
	const popup = fixture.render()
	assert.deepEqual(fixture.log, [])
	popup.window.show()
	assert.equal(popup.window.requested_visible, true)
	assert.deepEqual(fixture.log, ["show", "super.show", "reveal:true"])
})

test("escape and outside clicks close only when closing is handled", async (t) => {
	const fixture = await popup_fixture(t)
	const keys: unknown[][] = []
	const popup = fixture.render({
		visible: true,
		on_key: (...args) => keys.push(args),
	})
	fixture.log.length = 0
	popup.click.emit("pressed", 1, 15, 15)
	assert.deepEqual(fixture.log, [])
	popup.click.emit("pressed", 1, 50, 15)
	assert.deepEqual(fixture.log, ["hide", "reveal:false"])

	popup.window.visible = true
	fixture.log.length = 0
	popup.key.emit("key-pressed", 27, 9, 0)
	assert.deepEqual(fixture.log, ["hide", "reveal:false"])
	assert.deepEqual(keys, [[27, 0]])

	popup.window.visible = true
	fixture.log.length = 0
	popup.key.emit("key-pressed", 65, 38, 4)
	assert.deepEqual(fixture.log, [])
	assert.deepEqual(keys, [
		[27, 0],
		[65, 4],
	])

	const unmounted = fixture.render({ visible: true }, true, true)
	assert.equal(unmounted.closed_before_mount, false)

	const kept = fixture.render({ visible: true, handle_closing: false })
	fixture.log.length = 0
	kept.click.emit("pressed", 1, 50, 50)
	kept.key.emit("key-pressed", 27, 9, 0)
	assert.deepEqual(fixture.log, [])
})

test("cleanup hides the window immediately", async (t) => {
	const fixture = await popup_fixture(t)
	const popup = fixture.render({ visible: true })
	fixture.log.length = 0
	popup.dispose()
	assert.deepEqual(fixture.log, ["super.hide", "notify:visible"])
})

test("bar-attached popups sit on the bar edge above the dock and ignore other reserved zones", async (t) => {
	const fixture = await popup_fixture(t)
	const plain = fixture.render()
	assert.equal(plain.window.marginTop, undefined)
	assert.equal(plain.window.marginBottom, undefined)

	const attached = fixture.render({ attach_to_bar: true })
	assert.equal(attached.window.exclusivity, 2)
	assert.equal(attached.window.layer, 3)

	fixture.module.set_bar_thickness(40)
	assert.equal(attached.window.marginTop, 40)
	assert.equal(attached.window.marginBottom, 0)

	fixture.set_bar_position("bottom-center")
	assert.equal(attached.window.marginTop, 0)
	assert.equal(attached.window.marginBottom, 40)

	fixture.module.set_bar_thickness(52)
	assert.equal(attached.window.marginBottom, 52)
})

test("synchronous collapse only invokes superclass hide once", async (t) => {
	const fixture = await popup_fixture(t)
	const popup = fixture.render({ visible: true })
	const revealer = popup.revealer_node
	const set = revealer.set_reveal_child
	revealer.set_reveal_child = (value) => {
		set(value)
		if (!value) popup.revealer_node.emit("notify::child-revealed")
	}
	popup.window.hide()
	assert.equal(fixture.log.filter((line) => line === "super.hide").length, 1)
})
