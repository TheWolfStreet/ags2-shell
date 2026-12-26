import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import { create_jsx, gnim, make as make_node, nodes } from "../helpers.ts"

class FakeWindow {
	static $gtype = "GtkWindow"
	declare titlebar: ReturnType<typeof make_node>
	declare emit: (event: string) => void
	props: Record<string, any>
	children: unknown[]
	presented = 0
	closed = 0

	constructor(props: Record<string, any>) {
		this.props = props
		this.children = make_node("window", props).children
	}

	present() {
		this.presented++
	}

	close() {
		this.closed++
		this.emit("close-request")
	}
}

async function icon_chooser_fixture() {
	const windows: FakeWindow[] = []
	const pickers: Record<string, any>[] = []
	const idles: (() => void)[] = []
	const disposed: number[] = []
	const parent = new FakeWindow({})
	const jsx = create_jsx((type, props) => {
		const made =
			type === FakeWindow ? new FakeWindow(props) : make_node(type, props)
		if (made instanceof FakeWindow) windows.push(made)
		return made
	})

	const { choose_icon } = await load_module(
		"widget/shared/icon_picker_dialog.tsx",
		{
			ags: {
				...gnim,
				createRoot: (fn) =>
					gnim.createRoot((dispose) => {
						gnim.onCleanup(() => disposed.push(1))
						return fn(dispose)
					}),
			},
			"ags/gtk4": {
				Gdk: { KEY_Escape: 0xff1b },
				Gtk: {
					Window: FakeWindow,
					HeaderBar: "headerbar",
					EventControllerKey: "key-controller",
				},
			},
			"ags/gtk4/jsx-runtime": jsx,
			"$lib/app": { default: { name: "app" } },
			"$lib/time": {
				idle: (callback) => {
					idles.push(callback)
					return { cancel() {} }
				},
			},
			"./IconPicker": {
				IconPicker: (props) => {
					pickers.push(props)
					return { type: "icon_picker", props, children: [] }
				},
			},
		},
	)

	const picked: string[] = []
	choose_icon({ get_root: () => parent }, (name) => picked.push(name))
	return {
		window: windows[0],
		picker: pickers[0],
		picked,
		idles,
		disposed,
		parent,
	}
}

test("choosing an icon opens a modal window over its parent with an active picker", async () => {
	const fixture = await icon_chooser_fixture()
	assert.equal(fixture.window.presented, 1)
	assert.equal(fixture.window.props.transientFor, fixture.parent)
	assert.equal(fixture.window.props.modal, true)
	assert.equal(fixture.window.props.defaultWidth, 484)
	assert.equal(fixture.window.props.defaultHeight, 310)
	assert.equal(fixture.window.props.title, "Pick an Icon")
	assert.equal(fixture.window.props.class, "dialog icon-chooser")
	assert.equal(fixture.picker.active(), true)
	const [header] = nodes(fixture.window.children, "headerbar")
	assert.equal(fixture.window.titlebar, header)
	assert.equal(header.showTitleButtons, false)
	assert.equal(header.start.label, "Cancel")
})

test("picking reports the icon, closes the window and disposes after idle", async () => {
	const fixture = await icon_chooser_fixture()
	fixture.picker.on_pick("folder")
	assert.deepEqual(fixture.picked, ["folder"])
	assert.equal(fixture.window.closed, 1)
	assert.equal(fixture.picker.active(), false)
	assert.deepEqual(fixture.disposed, [])
	for (const callback of fixture.idles.splice(0)) callback()
	assert.deepEqual(fixture.disposed, [1])
})

test("escape and cancel close without picking", async () => {
	const escape = await icon_chooser_fixture()
	const [controller] = nodes(escape.window.children, "key-controller")
	assert.equal(controller.emit("key-pressed", 0x61), false)
	assert.equal(escape.window.closed, 0)
	assert.equal(controller.emit("key-pressed", 0xff1b), true)
	assert.equal(escape.window.closed, 1)
	assert.equal(escape.picker.active(), false)
	assert.deepEqual(escape.picked, [])

	const cancel = await icon_chooser_fixture()
	assert.equal(cancel.picker.active(), true)
	cancel.window.titlebar.start.emit("clicked")
	assert.equal(cancel.window.closed, 1)
	assert.equal(cancel.picker.active(), false)
	assert.deepEqual(cancel.picked, [])
})
