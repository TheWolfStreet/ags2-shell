import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import {
	create_jsx,
	emitter,
	gnim,
	has_gtk_test_tools,
	mount,
	nodes,
	available,
	measure_component,
} from "../helpers.ts"

type widget = ReturnType<typeof emitter> & {
	type: string
	props: Record<string, any>
	children: widget[]
	parent?: widget | null
	name?: string
	reveal_child?: boolean
	child_revealed?: boolean
	height?: number
	text: string
	get_name(): string
	get_parent(): widget | null
	get_first_child(): widget | null
	get_next_sibling(): widget | null
	get_reveal_child(): boolean
	get_child_revealed(): boolean
	get_height(): number
	get_text(): string
	set_reveal_child(value: boolean): void
	set_text(value: string): void
	reorder_child_after(child: widget, previous: widget | null): void
}

const catalog = [
	["Telegram", "old Mailbox new"],
	["TextEditor", "old Notes new"],
	[
		"Btop",
		"old Processes",
		"System monitor\nCPU\nMemory\nDisk\nNetwork\nProcesses",
	],
	["Steam", "old Store new"],
	["Scout", "old Tools new"],
	["Soldier", "old Utilities new"],
	["Sniper", "Sniper utility new"],
] as const

function slide_order(bottom: boolean) {
	const old = ["Telegram", "TextEditor", "Btop", "Steam", "Scout", "Soldier"]
	if (bottom) old.reverse()
	const siblings = bottom ? ["Sniper", ...old] : [...old, "Sniper"]
	return { old, siblings, next: siblings.filter((id) => id !== "Btop") }
}

async function launcher_fixture(bottom: boolean) {
	const applications = emitter({
		fields: {
			list: catalog.map(([id, name, description = ""]) => ({
				name,
				description,
				get_name: () => name,
				get_entry: () => id,
				get_icon_name: () => "icon",
			})),
			favorites: [],
		},
	})
	const [position] = gnim.createState(bottom ? "bottom-center" : "top-center")
	const [duration] = gnim.createState(420)
	const [max] = gnim.createState(6)
	const [scale] = gnim.createState(1)
	const [margin] = gnim.createState(0)
	const [location] = gnim.createState("none")
	let window: widget | undefined
	let entry: widget | undefined

	function make(type: string, props: Record<string, any>): widget {
		const node: widget = Object.assign(emitter(), {
			type,
			props: {},
			children: [] as widget[],
			name: props.name ?? "",
			reveal_child: false,
			child_revealed: false,
			height: 0,
			text: props.text ?? "",
			get_name() {
				return node.name ?? ""
			},
			get_parent() {
				return node.parent ?? null
			},
			get_first_child() {
				return node.children[0] ?? null
			},
			get_next_sibling() {
				const siblings = node.parent?.children ?? []
				return siblings[siblings.indexOf(node) + 1] ?? null
			},
			get_reveal_child() {
				return node.reveal_child ?? false
			},
			get_child_revealed() {
				return node.child_revealed ?? false
			},
			get_height() {
				return node.height ?? 0
			},
			set_reveal_child(value: boolean) {
				if (node.reveal_child === value) return

				node.reveal_child = value
				node.emit("notify::reveal-child")
			},
			set_text(value: string) {
				if (node.text === value) return

				node.text = value
				node.emit("notify::text")
			},
			get_text() {
				return node.text
			},
			grab_focus() {},
			reorder_child_after(child: widget, previous: widget | null) {
				const current = node.children.indexOf(child)
				assert.notEqual(current, -1)
				node.children.splice(current, 1)
				node.children.splice(
					previous ? node.children.indexOf(previous) + 1 : 0,
					0,
					child,
				)
			},
		})

		if (type === "entry") entry = node
		if (type === "window") window = node
		return node
	}

	const jsx = create_jsx(make)
	const { Launcher } = await load_module(
		"widget/Bar/components/Launcher/index.tsx",
		{
			ags: gnim,
			"ags/gtk4": {
				Astal: { Layer: { OVERLAY: 1 }, Exclusivity: { NORMAL: 0 } },
				Gtk: {
					Orientation: { VERTICAL: 1 },
					Align: { CENTER: 1, END: 2 },
					Justification: { LEFT: 1 },
					RevealerTransitionType: { SLIDE_DOWN: 5, SLIDE_UP: 4 },
					Separator: "separator",
				},
				Gdk: {
					ModifierType: { ALT_MASK: 8 },
					...Object.fromEntries(
						Array.from({ length: 9 }, (_, index) => [
							`KEY_${index + 1}`,
							index + 1,
						]),
					),
				},
			},
			"ags/gtk4/jsx-runtime": jsx,
			"gi://AstalApps": { default: {} },
			"$lib/app": { default: { get_window: () => window } },
			"$lib/app_launch": {
				launch_app: () => Promise.resolve({ ok: true }),
			},
			"$lib/time": {
				debounce: (_delay, callback) => ({ call: callback, cancel() {} }),
			},
			"$service/application_catalog": { applications },
			"$shell/options": {
				default: {
					launcher: { position, scale, margin, apps: { max } },
					transition: { duration },
					favorites: { location },
					bar: { launcher: { icon: "icon" } },
				},
				scale_factor: () => 1,
				shows_favorites: () => false,
				slide_for_position: (value: string) =>
					value.startsWith("bottom") ? 4 : 5,
			},
			"style/runtime_css": { scaled_token_overrides: () => "" },
			"widget/shared/ApplicationIcon": {
				ApplicationIcon: (props) => jsx.jsx("icon", props),
			},
			"widget/shared/Placeholder": {
				Placeholder: (props) => jsx.jsx("placeholder", props),
			},
			"widget/shared/PopupWindow": {
				PopupWindow: (props) => jsx.jsx("window", props),
			},
			"../PanelButton": { PanelButton: (props) => jsx.jsx("panel", props) },
			"./search": await load_module("widget/Bar/components/Launcher/search.ts"),
		},
	)
	const mounted = mount(() => Launcher.Window())
	assert.equal(mounted.tree, window)
	assert.ok(entry)
	const result_box = nodes(window!, "box").find((box) =>
		box.children.some((child) => child.get_name() === "Btop"),
	)
	assert.ok(result_box)
	assert.equal(entry!.text, "")
	assert.equal(entry!.get_text(), "")
	assert.equal(entry!.parent?.children.includes(entry!), true)
	assert.equal(entry!.get_parent(), entry!.parent)
	assert.equal(
		result_box.children.every((row) => row.get_parent() === result_box),
		true,
	)
	const snapshot = () => ({
		siblings: result_box.children.map((row) => row.get_name()),
		visible: result_box.children
			.filter((row) => row.get_reveal_child())
			.map((row) => row.get_name()),
		transitions: result_box.children.map((row) => row.transitionType),
	})

	return {
		snapshot,
		rows: () => result_box.children,
		query: (value: string) => entry!.set_text(value),
		dispose: mounted.dispose,
	}
}

test("mounted launcher retains row positions while queries reverse", async () => {
	for (const bottom of [false, true]) {
		const fixture = await launcher_fixture(bottom)
		const order = slide_order(bottom)
		const rows = new Map(fixture.rows().map((row) => [row.get_name(), row]))

		fixture.query("old")
		const before = fixture.snapshot()
		assert.deepEqual(before.visible, order.old)

		fixture.query("new")
		const next = fixture.snapshot()
		assert.deepEqual(next.siblings, order.siblings)
		assert.deepEqual(next.visible, order.next)
		assert.ok(next.transitions.every((value) => value === (bottom ? 4 : 5)))

		fixture.query("old")
		const returning = fixture.snapshot()
		assert.deepEqual(returning.siblings, order.siblings)
		assert.deepEqual(returning.visible, order.old)

		fixture.query("new")
		const reversed = fixture.snapshot()
		assert.deepEqual(reversed.siblings, order.siblings)
		assert.deepEqual(reversed.visible, order.next)
		for (const row of fixture.rows())
			assert.equal(row, rows.get(row.get_name()))

		fixture.dispose()
	}
})

const native = { skip: !has_gtk_test_tools() || !available("ags") }

function measure_launcher(script: string) {
	return measure_component(
		"Launcher",
		[
			"$service/application_catalog",
			"$lib/app_launch",
			"$lib/time",
			"style/runtime_css",
			"widget/shared/ApplicationIcon",
		],
		`
import GObject from "gi://GObject"
const Catalog = GObject.registerClass({ Properties: {
    list: GObject.ParamSpec.jsobject("list", "", "", GObject.ParamFlags.READABLE),
    favorites: GObject.ParamSpec.jsobject("favorites", "", "", GObject.ParamFlags.READABLE),
} }, class Catalog extends GObject.Object {
    get list() { return this.entries }
    get favorites() { return [] }
})
export const applications = new Catalog()
applications.entries = []
export function set_catalog(entries) {
    applications.entries = entries.map(([id, name, description = ""]) => ({
        name, description, get_name: () => name, get_entry: () => id, get_icon_name: () => id,
    }))
    applications.notify("list")
}
export const [position, set_position] = createState("top-center")
export const [duration, set_duration] = createState(0)
export const scale_factor = () => 1
export const shows_favorites = () => false
export const slide_for_position = edge => edge.startsWith("bottom")
    ? Gtk.RevealerTransitionType.SLIDE_UP : Gtk.RevealerTransitionType.SLIDE_DOWN
export const scaled_token_overrides = () => ""
export const debounce = (_ms, callback) => ({ call: callback, cancel() {} })
export function launch_app() { throw new Error("unexpected launch") }
export const ApplicationIcon = ({ size }) => new Gtk.Box({ width_request: size.peek(), height_request: size.peek() })
export default {
    launcher: { position, scale: createState(1)[0], margin: createState(0)[0], apps: { max: createState(6)[0] } },
    favorites: { location: createState("none")[0] }, transition: { duration },
}
`,
		`
function children(parent) {
    const items = []
    for (let child = parent.get_first_child(); child; child = child.get_next_sibling()) items.push(child)
    return items
}
function find(parent, match) {
    if (match(parent)) return parent
    for (const child of children(parent)) {
        const result = find(child, match)
        if (result) return result
    }
}
function wait(ms) {
    const loop = new GLib.MainLoop(null, false)
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { loop.quit(); return GLib.SOURCE_REMOVE })
    loop.run()
}
Gtk.Settings.get_default().gtk_enable_animations = true
const results = []
for (const bottom of [false, true]) {
    fixture.set_position(bottom ? "bottom-center" : "top-center")
    fixture.set_duration(0)
    const { window, dispose } = mount()
    const entry = find(window, node => node instanceof Gtk.Entry)
    entry.set_text("")
    ${script}
    entry.set_text("")
    dispose()
    window.destroy()
}
print(JSON.stringify(results))`,
	)
}

test(
	"native launcher rows retain positions throughout top and bottom slide transitions",
	native,
	() => {
		const results = measure_launcher(`
    fixture.set_catalog(${JSON.stringify(catalog)})
    const box = find(window, node => node.get_name() === "Btop").get_parent()
    function sample() {
        const rows = {}
        for (const row of children(box)) {
            const [ok, bounds] = row.compute_bounds(box)
            rows[row.get_name()] = { height: row.get_height(), y: ok ? bounds.origin.y : null,
                target: row.get_reveal_child(), revealed: row.get_child_revealed(), transition: row.get_transition_type() }
        }
        const siblings = children(box).map(row => row.get_name())
        return { rows, siblings, visible: siblings.filter(id => rows[id].height > 0) }
    }
    entry.set_text("old")
    window.set_size_request(-1, 700)
    window.present()
    wait(150)
    const before = sample()
    fixture.set_duration(420)
    entry.set_text("new")
    const start = sample()
    wait(100)
    const early = sample()
    wait(120)
    const middle = sample()
    wait(350)
    const end = sample()
    entry.set_text("old")
    wait(90)
    const returning = sample()
    entry.set_text("new")
    const reversed = sample()
    wait(500)
    fixture.set_duration(0)
    entry.set_text("old")
    wait(40)
    results.push({ bottom, before, start, early, middle, end, returning, reversed, instant: sample() })`)
		assert.equal(results.length, 2)
		for (const {
			bottom,
			before,
			start,
			early,
			middle,
			end,
			returning,
			reversed,
			instant,
		} of results) {
			const order = slide_order(bottom)
			const neighbor = bottom ? "TextEditor" : "Steam"
			assert.deepEqual(before.siblings, [...order.old, "Sniper"])
			assert.deepEqual(before.visible, order.old)
			assert.ok(before.rows.Btop.height > end.rows.Sniper.height)
			assert.deepEqual(end.visible, order.next)
			assert.deepEqual(instant.visible, order.old)
			assert.equal(start.rows.Sniper.height, 0)
			assert.ok(
				early.rows.Sniper.height > 0 &&
					early.rows.Sniper.height < end.rows.Sniper.height,
			)
			assert.ok(
				early.rows.Btop.height > 0 &&
					early.rows.Btop.height < before.rows.Btop.height,
			)
			assert.ok(middle.rows.Btop.height < early.rows.Btop.height)
			assert.ok(early.rows[neighbor].y < before.rows[neighbor].y)
			assert.ok(middle.rows[neighbor].y < early.rows[neighbor].y)
			assert.equal(end.rows.Btop.height, 0)
			assert.ok(returning.rows.Btop.height > 0)
			assert.equal(returning.rows.Btop.revealed, false)
			assert.deepEqual(reversed.siblings, returning.siblings)
			assert.equal(reversed.rows.Btop.height, returning.rows.Btop.height)
			assert.equal(reversed.rows.Btop.target, false)
			assert.equal(instant.rows.Btop.height, before.rows.Btop.height)
			assert.equal(instant.rows.Sniper.height, 0)
			for (const frame of [
				before,
				start,
				early,
				middle,
				end,
				returning,
				reversed,
				instant,
			]) {
				if (frame !== before) assert.deepEqual(frame.siblings, order.siblings)
				const ordered = frame.visible.map((id) => frame.rows[id])
				for (const [index, row] of ordered.entries()) {
					assert.notEqual(row.y, null)
					assert.equal(row.transition, bottom ? 4 : 5)
					if (!index) continue

					const previous = ordered[index - 1]
					assert.ok(Math.abs(row.y - previous.y - previous.height) <= 1)
				}
			}
		}
	},
)

test(
	"the launcher reserves catalog width before matches and shrinks when the widest app leaves",
	native,
	() => {
		const results = measure_launcher(`
    const narrow = ["one", "One", "A very long description that wraps at the original thirty character limit"]
    const wide = ["two", "Widest installed application title with considerably more text than the minimum"]
    fixture.set_catalog([narrow, wide])
    window.present()
    function width() {
        wait(60)
        return window.get_child().measure(Gtk.Orientation.HORIZONTAL, -1)[1]
    }
    const initial = width()
    entry.set_text("One")
    const matched = width()
    const unused = find(window, node => node.get_name() === "two")
    const cold = !find(unused, node => node instanceof Gtk.Button)
    entry.set_text("missing")
    const empty = width()
    entry.set_text("Widest")
    const widest = width()
    const label = find(unused, node => node instanceof Gtk.Label && node.get_label() === wide[1])
    const lines = label.get_layout().get_line_count()
    entry.set_text("")
    fixture.set_catalog([narrow])
    const reduced = width()
    entry.set_text("One")
    results.push({ initial, matched, empty, widest, cold, lines, reduced, rematched: width() })`)
		assert.equal(results.length, 2)
		for (const size of results) {
			assert.equal(size.cold, true)
			assert.equal(size.lines, 1)
			assert.equal(size.initial, size.matched)
			assert.equal(size.initial, size.empty)
			assert.equal(size.initial, size.widest)
			assert.ok(size.reduced < size.initial)
			assert.equal(size.rematched, size.reduced)
		}
	},
)
