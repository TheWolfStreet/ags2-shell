import assert from "node:assert/strict"
import test from "node:test"

import { create_jsx, emitter, gnim, make, mount } from "../helpers.ts"
import { load_module } from "../load_module.ts"

async function panel_button_fixture(window_visible: boolean | null) {
	const toggled: unknown[] = []
	const listeners = new Map<string, (visible: boolean) => void>()
	const released: string[] = []
	const jsx_runtime = create_jsx((type, props) =>
		Object.assign(emitter({ fields: make(type, props) }), { classes: [] }),
	)

	const window =
		window_visible === null ? null : { is_visible: () => window_visible }
	const module = await load_module("widget/Bar/components/PanelButton.tsx", {
		ags: gnim,
		"ags/gtk4": { Gtk: { Align: { CENTER: 3 } } },
		"ags/gtk4/jsx-runtime": jsx_runtime,
		"$lib/app": { default: { get_window: () => window } },
		"$lib/gtk": {
			set_class: (widget, name, enabled) =>
				widget.classes.push([name, enabled]),
		},
		"$lib/windowing": {
			on_window_toggle: (name, fn) => {
				listeners.set(name, fn)
				return () => {
					listeners.delete(name)
					released.push(name)
				}
			},
		},
		"widget/shared/PopupWindow": {
			toggle_window: (name) => toggled.push(name),
		},
	})
	return {
		module,
		jsx: jsx_runtime.jsx,
		toggled,
		listeners,
		released,
	}
}

test("a target window names the button, toggles it and mirrors its visibility", async () => {
	const fixture = await panel_button_fixture(true)
	const mounted: unknown[] = []
	const { tree: node, dispose } = mount(() =>
		fixture.jsx(fixture.module.PanelButton, {
			target_window: "powermenu",
			class: "extra",
			$: (self) => {
				assert.deepEqual(self.classes, [["active", true]])
				mounted.push(self)
			},
		}),
	)
	assert.equal(node.props.name, "powermenu")
	assert.equal(node.props.class, "powermenu extra")
	assert.equal(node.props.canFocus, false)
	assert.equal(node.props.valign, 3)

	node.emit("clicked")
	assert.deepEqual(fixture.toggled, ["powermenu"])
	assert.equal(mounted.length, 1)
	assert.equal(mounted[0], node)

	fixture.listeners.get("powermenu")!(false)
	assert.deepEqual(node.classes.at(-1), ["active", false])
	dispose()
	assert.deepEqual(fixture.released, ["powermenu"])
	assert.equal(fixture.listeners.size, 0)
	assert.equal(node.listeners.size, 0)
})

test("a missing target window still subscribes without an initial class", async () => {
	const fixture = await panel_button_fixture(null)
	const { tree: self, dispose } = mount(() =>
		fixture.jsx(fixture.module.PanelButton, {
			target_window: "launcher",
		}),
	)
	assert.deepEqual(self.classes, [])
	assert.ok(fixture.listeners.has("launcher"))
	dispose()
	assert.deepEqual(fixture.released, ["launcher"])
	assert.equal(fixture.listeners.size, 0)
})

test("a plain button keeps its own click handler and tracks nothing", async () => {
	const fixture = await panel_button_fixture(true)
	const clicks: unknown[] = []
	const { tree: node, dispose } = mount(() =>
		fixture.jsx(fixture.module.PanelButton, {
			class: "media",
			onClicked: () => clicks.push(true),
		}),
	)
	assert.equal(node.props.name, undefined)
	assert.ok(node.props.class.split(" ").includes("media"))
	node.emit("clicked")
	assert.deepEqual(fixture.toggled, [])
	assert.deepEqual(clicks, [true])
	assert.deepEqual(node.classes, [])
	assert.equal(fixture.listeners.size, 0)
	dispose()
	assert.equal(node.listeners.size, 0)
	assert.deepEqual(fixture.released, [])
})
