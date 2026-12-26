import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import * as icons from "../../lib/icons.ts"
import { create_jsx, gnim, immediate_idle, mount, nodes } from "../helpers.ts"

const primary = 1
const secondary = 3
const control = 4
const shift = 1

class fake_label {
	create_pango_layout() {
		let text = ""
		return {
			set_font_description() {},
			set_text(value: string) {
				text = value
			},
			get_pixel_size: () => [text.length * 7],
		}
	}
}

async function icon_fixture(
	t: TestContext,
	file: Record<string, unknown> = {},
) {
	const calls: unknown[][] = []
	const record =
		(name: string) =>
		(...args) =>
			calls.push([name, ...args])

	const [selected, set_selected] = gnim.createState([] as string[])
	const [rename_path, set_rename_path] = gnim.createState(null as string | null)
	const [rename_value, set_name] = gnim.createState("renamed")
	const [dragged_paths, set_dragged_paths] = gnim.createState(new Set<string>())
	const [metrics, set_metrics] = gnim.createState({
		icon_px: 56,
		cell_px: 100,
	})
	const [clipboard, set_clipboard] = gnim.createState(
		null as {
			operation: string
			paths: string[]
		} | null,
	)

	const jsx = create_jsx()
	const imports = {
		ags: gnim,
		"ags/gtk4": {
			Gdk: {
				BUTTON_PRIMARY: primary,
				BUTTON_SECONDARY: secondary,
				ModifierType: { CONTROL_MASK: control, SHIFT_MASK: shift },
			},
			Gtk: {
				Align: { START: 1, CENTER: 3, FILL: 0, END: 2 },
				Orientation: { VERTICAL: 1 },
				ContentFit: { COVER: 2 },
				Overflow: { HIDDEN: 1 },
				Justification: { CENTER: 2 },
				Label: fake_label,
				Window: class {},
				Picture: "Picture",
				Text: "Text",
				GestureClick: "GestureClick",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"$lib/time": { idle: immediate_idle },
		"gi://Pango": {
			default: {
				SCALE: 1024,
				Weight: { MEDIUM: 500 },
				FontDescription: class {
					set_family() {}
					set_size() {}
					set_weight() {}
				},
			},
		},
		"$lib/gtk": {
			parse_font: () => ({ family: "Sans", size: 11 }),
			held: (state, mask) => (state & mask) !== 0,
		},
		"$shell/options": {
			default: {
				font: () => "Sans 11",
				desktop: { iconSize: gnim.createState("small")[0] },
			},
			scale_factor: () => 1,
		},
		"../grid_geometry": { desktop_icon_metrics_of: () => metrics() },
		"$lib/textures": {
			decode_size: (size: number) =>
				[32, 64, 128, 256, 512].find((step) => step >= size) ?? 512,
			blank_texture: () => "hidden",
			create_texture_accessor: (path, size) => () => `${path}@${size}`,
		},
		"./ContextMenu": {
			desktop_context_menu: { hide: record("hide"), show: record("show") },
		},
		"../desktop_model": {
			desktop_clipboard: clipboard,
			desktop_interaction: {
				selected,
				select: (paths) => {
					calls.push(["select", paths])
					set_selected(paths)
				},

				rename: {
					path: rename_path,
					value: rename_value,
					set_value: record("rename.set_value"),
					commit: record("rename.commit"),
				},
			},
			open_desktop_files: record("open"),
		},
	}

	const module = await load_module(
		"widget/Desktop/components/Icon.tsx",
		imports,
	)

	const desktop_file = {
		path: "/d/notes.txt",
		name: "notes.txt",
		icon: "text-x-generic",
		content_type: "text/plain",
		...file,
	}
	let begin_drag = () => {}
	const view = mount(() =>
		module.DesktopIcon({
			file: desktop_file,
			monitor: "gdk-monitor",
			monitor_id: gnim.createState("monitor:a")[0],
			drag: {
				dragged_paths,
				attach_source: (_widget, _path, on_begin) => {
					begin_drag = on_begin
				},
			},
		}),
	)
	t.after(view.dispose)
	const tree = view.tree

	calls.splice(0)
	const [click] = nodes(tree, "GestureClick")
	const gesture = (
		button: number,
		modifiers = 0,
		position: unknown = [true, 30, 40],
	) => ({
		get_current_button: () => button,
		get_current_event_state: () => modifiers,
		get_current_event: () =>
			position ? { get_position: () => position } : null,
	})
	return {
		tree,
		calls,
		selected,
		select: set_selected,
		set_rename_path,
		set_name,
		set_dragged_paths,
		set_metrics,
		set_clipboard,
		begin_drag: () => begin_drag(),
		press: (button: number, count = 1, modifiers = 0, position?: unknown) => {
			Object.assign(click, gesture(button, modifiers, position))
			click.emit("pressed", count)
		},
		release: (button: number) => {
			Object.assign(click, gesture(button))
			click.emit("released")
		},
		find: (matches: (node) => boolean) => nodes(tree).filter(matches),
	}
}

test("icon classes follow selection, drag and drag-pack membership", async (t) => {
	const fixture = await icon_fixture(t)
	const classes = () => new Set(fixture.tree.cssClasses)
	assert.deepEqual(classes(), new Set(["desktop-icon"]))

	fixture.select(["/d/notes.txt"])
	assert.deepEqual(classes(), new Set(["desktop-icon", "selected"]))

	fixture.set_dragged_paths(new Set(["/d/notes.txt"]))
	assert.deepEqual(classes(), new Set(["desktop-icon", "selected", "dragging"]))

	fixture.set_dragged_paths(new Set(["/d/notes.txt", "/d/other"]))
	assert.deepEqual(
		classes(),
		new Set(["desktop-icon", "selected", "dragging", "drag-pack"]),
	)

	fixture.select([])
	fixture.set_dragged_paths(new Set())
	assert.deepEqual(classes(), new Set(["desktop-icon"]))
})

test("primary clicks select, toggle with Ctrl, defer inside a group and open on double click", async (t) => {
	const fixture = await icon_fixture(t)
	fixture.press(primary)
	fixture.release(primary)
	assert.deepEqual(fixture.calls.splice(0), [
		["hide"],
		["select", ["/d/notes.txt"]],
	])

	fixture.press(primary, 1, control)
	assert.deepEqual(fixture.selected.peek(), ["/d/notes.txt"])
	fixture.release(primary)
	assert.deepEqual(fixture.selected.peek(), [])

	fixture.press(primary, 1, control)
	assert.deepEqual(fixture.selected.peek(), ["/d/notes.txt"])

	fixture.select(["/d/other", "/d/notes.txt"])
	fixture.calls.splice(0)
	fixture.press(primary)
	assert.deepEqual(fixture.calls.splice(0), [["hide"]])
	fixture.release(primary)
	assert.deepEqual(fixture.calls.splice(0), [["select", ["/d/notes.txt"]]])

	fixture.select(["/d/other", "/d/notes.txt"])
	fixture.calls.splice(0)
	fixture.press(primary)
	fixture.begin_drag()
	fixture.release(primary)
	assert.deepEqual(fixture.calls.splice(0), [["hide"]])

	fixture.select(["/d/other", "/d/notes.txt"])
	fixture.press(primary)
	fixture.release(primary)
	assert.deepEqual(fixture.selected.peek(), ["/d/notes.txt"])

	fixture.select(["/d/other", "/d/notes.txt"])
	fixture.press(primary, 1, control)
	fixture.begin_drag()
	fixture.release(primary)
	assert.deepEqual(fixture.selected.peek(), ["/d/other", "/d/notes.txt"])

	fixture.select(["/d/other"])
	fixture.press(primary, 2)
	assert.deepEqual(fixture.calls.splice(0).at(-1), ["open", ["/d/notes.txt"]])

	fixture.release(secondary)
	assert.deepEqual(fixture.calls, [])
})

test("secondary clicks keep a group selection and open the menu at the event point", async (t) => {
	const fixture = await icon_fixture(t)
	fixture.press(secondary, 1, shift)
	assert.deepEqual(fixture.calls.splice(0), [
		["select", ["/d/notes.txt"]],
		[
			"show",
			{
				monitor: "gdk-monitor",
				monitor_id: "monitor:a",
				x: 30,
				y: 40,
				shift: true,
			},
		],
	])

	fixture.select(["/d/a", "/d/notes.txt"])
	fixture.calls.splice(0)
	fixture.press(secondary, 2)
	fixture.press(secondary, 1, 0, [false, 1, 1])
	fixture.press(secondary, 1, 0, null)
	assert.deepEqual(fixture.calls.splice(0), [
		[
			"show",
			{
				monitor: "gdk-monitor",
				monitor_id: "monitor:a",
				x: 30,
				y: 40,
				shift: false,
			},
		],
	])

	fixture.press(2)
	assert.deepEqual(fixture.calls, [])
})

test("pressing commits another icon's rename and ignores presses on the icon being renamed", async (t) => {
	const fixture = await icon_fixture(t)
	fixture.set_rename_path("/d/notes.txt")
	fixture.press(primary)
	assert.deepEqual(fixture.calls.splice(0), [])

	fixture.set_rename_path("/d/other")
	fixture.press(primary)
	assert.deepEqual(fixture.calls.splice(0, 2), [["rename.commit"], ["hide"]])
})

test("labels take two lines, keep the file type and offer the full name", async (t) => {
	const fixture = await icon_fixture(t, {
		name: "a-very-long-name.txt",
		display_name: "quarterly_report_with_every_appendix.pdf",
	})
	const [label] = fixture.find((node) => node.type === "label")
	const [editor] = fixture.find((node) => node.type === "Text")
	assert.equal(label.label, "quarterly_\nrepo…x.pdf")
	assert.equal(label.tooltipText, "quarterly_report_with_every_appendix.pdf")
	assert.equal(label.visible, true)
	assert.equal(editor.visible, false)

	fixture.set_metrics({ icon_px: 56, cell_px: 276 })
	assert.equal(label.label, "quarterly_report_with_every_\nappendix.pdf")
	assert.equal(label.tooltipText, "")

	fixture.set_rename_path("/d/notes.txt")
	assert.equal(label.visible, false)
	assert.equal(editor.visible, true)
	assert.equal(editor.text, "renamed")
})

test("image and themed icons, cut state and launcher emblem", async (t) => {
	const image = await icon_fixture(t, {
		path: "/d/photo.JPG",
		name: "photo.JPG",
	})
	const [picture] = image.find((node) => node.type === "Picture")
	const [themed, emblem] = image.find((node) => node.type === "image")
	const visual = image.find((node) =>
		node.cssClasses?.includes("desktop-icon-visual"),
	)[0]
	assert.equal(picture.get_parent()?.get_parent(), visual)
	assert.equal(emblem.get_parent(), visual)
	assert.deepEqual(visual.overlays, [emblem])
	assert.equal(picture.paintable, "/d/photo.JPG@64")
	assert.equal(picture.visible, true)
	assert.equal(themed.visible, false)

	image.set_clipboard({ operation: "copy", paths: ["/d/photo.JPG"] })
	assert.equal(picture.paintable, "/d/photo.JPG@64")
	image.set_clipboard({ operation: "cut", paths: [] })
	assert.equal(picture.paintable, "/d/photo.JPG@64")
	image.set_clipboard({ operation: "cut", paths: ["/d/photo.JPG"] })
	assert.equal(picture.paintable, "hidden")
	assert.equal(themed.iconName, "edit-cut")
	assert.equal(emblem.visible, false)
	image.set_clipboard(null)
	assert.equal(picture.paintable, "/d/photo.JPG@64")
	assert.equal(themed.iconName, "text-x-generic")

	const launcher = await icon_fixture(t, {
		path: "/d/tool.Desktop",
		icon_file: "/icons/tool.png",
	})
	const [launcher_picture] = launcher.find((node) => node.type === "Picture")
	const [launcher_icon, launcher_emblem] = launcher.find(
		(node) => node.type === "image",
	)
	const launcher_visual = launcher.find((node) =>
		node.cssClasses?.includes("desktop-icon-visual"),
	)[0]
	assert.deepEqual(launcher_visual.overlays, [launcher_emblem])
	assert.equal(launcher_picture.paintable, "/icons/tool.png@64")
	assert.equal(launcher_emblem.visible, true)
	assert.equal(launcher_emblem.iconName, icons.default.ui.link)
	assert.equal(launcher_emblem.pixelSize, 12)

	launcher.set_clipboard({ operation: "cut", paths: ["/d/tool.Desktop"] })
	assert.equal(launcher_emblem.visible, false)

	const plain = await icon_fixture(t)
	const [plain_icon] = plain.find((node) => node.type === "image")
	assert.equal(plain_icon.iconName, "text-x-generic")
	assert.equal(
		plain.find((node) => node.type === "Picture")[0].paintable,
		"hidden",
	)
	assert.equal(launcher_icon.iconName, "edit-cut")
})

test("rename selects Unicode characters before the extension", async (t) => {
	const fixture = await icon_fixture(t)
	fixture.set_name("🚀x.txt")
	fixture.set_rename_path("/d/notes.txt")
	const [text] = fixture.find((node) => node.type === "Text")
	let end = 0
	text.props.onNotifyEditable({
		editable: true,
		has_focus: true,
		grab_focus() {},
		get_text: () => "🚀x.txt",
		select_region(_start, n) {
			end = n
		},
	})
	assert.equal(end, 2)
})

test("a themed image name alone does not trigger a preview", async (t) => {
	const fixture = await icon_fixture(t, { icon: "image-viewer" })
	assert.equal(
		fixture.find((node) => node.type === "Picture")[0].paintable,
		"hidden",
	)
})
