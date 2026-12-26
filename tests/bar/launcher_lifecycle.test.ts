import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import {
	capture_idle,
	type fake_idle as fake_timer,
	create_jsx,
	emitter,
	gnim,
	mount,
	nodes,
	tick,
} from "../helpers.ts"
import * as result from "../../lib/result.ts"

type fake_node = {
	type: unknown
	props: Record<string, any>
	children: any[]
	[key: string]: any
}

async function launcher_fixture({ bottom = false, empty = false } = {}) {
	const timers: fake_timer[] = []
	const schedule_idle = capture_idle(timers)
	const launched: { get_entry(): string }[] = []
	let result_reparents = 0
	let text_notifications = 0
	let launch_result = result.ok(undefined)
	let window
	let entry

	const applications = emitter({ fields: { list: [], favorites: [] } })
	const set_catalog = (list) => {
		applications.list = list
		applications.emit("notify::list")
	}
	const set_favorites = (favorites) => {
		applications.favorites = favorites
		applications.emit("notify::favorites")
	}
	const window_calls: string[] = []
	const [max, set_max] = gnim.createState(9)
	const [position, set_position] = gnim.createState(
		bottom ? "bottom-center" : "top-center",
	)
	const [duration, set_duration] = gnim.createState(200)
	const [location] = gnim.createState("launcher")

	const apps = (id, name, icon = id) => ({
		name,
		description: "Description",
		get_name: () => name,
		get_entry: () => id,
		get_icon_name: () => icon,
	})

	const make = (type, props: Record<string, any>) => {
		const node: fake_node = Object.assign(emitter(), {
			type,
			props: {},
			children: [] as fake_node[],
			get_name: () => node.name ?? "",
			get_first_child() {
				return node.children[0] ?? null
			},
			get_next_sibling() {
				const siblings = node.parent?.children ?? []
				return siblings[siblings.indexOf(node) + 1] ?? null
			},
			reorder_child_after(child, previous) {
				const current = node.children.indexOf(child)
				assert.notEqual(current, -1)
				node.children.splice(current, 1)
				node.children.splice(
					previous === null ? 0 : node.children.indexOf(previous) + 1,
					0,
					child,
				)
			},
		})

		if (type === "revealer") {
			if (props.name) {
				const id = node.connect("notify::parent", () => {
					if (node.get_parent()) result_reparents++
				})
				gnim.onCleanup(() => node.disconnect(id))
			}

			let revealed = false
			let target = false
			node.height = 0
			node.get_height = () => node.height
			node.reveal_history = []

			node.get_reveal_child = () => target
			node.get_child_revealed = () => revealed
			node.get_mapped = () => true

			node.set_reveal_child = (next) => {
				if (target === next) return

				target = next
				node.reveal_history.push(next)
				node.emit("notify::reveal-child")
				if (duration.peek() === 0) node.finish()
			}

			node.finish = () => {
				if (revealed === target) return
				revealed = target
				node.height = target ? 64 : 0
				node.emit("notify::child-revealed")
			}

			node.handler_count = () => node.listeners.size
		} else if (type === "entry") {
			entry = node
			let text = props.text ?? ""
			Object.defineProperty(node, "text", {
				get: () => text,
				set(value) {
					if (text === value) return
					text = value
					text_notifications++
					node.emit("notify::text")
				},
			})
			node.get_text = () => node.text
			node.set_text = (value) => {
				node.text = value
			}
			node.grab_focus = () => {}
		}
		return node
	}
	const jsx = create_jsx(make)

	const imports = {
		ags: gnim,
		"ags/gtk4": {
			Astal: {
				Layer: { OVERLAY: 1 },
				Exclusivity: { NORMAL: 1 },
				Keymode: { ON_DEMAND: 1 },
			},
			Gtk: {
				RevealerTransitionType: { SLIDE_DOWN: 5, SLIDE_UP: 4 },
				Orientation: { VERTICAL: 1 },
				Align: { CENTER: 1, END: 2 },
				Justification: { LEFT: 1 },
				Separator: (props) => jsx.jsx("separator", props),
			},
			Gdk: {
				ModifierType: { ALT_MASK: 8 },
				...Object.fromEntries(
					Array.from({ length: 9 }, (_value, i) => [`KEY_${i + 1}`, i + 1]),
				),
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"gi://AstalApps": { default: {} },
		"widget/shared/ApplicationIcon": {
			ApplicationIcon: (props) => jsx.jsx("icon", props),
		},
		"widget/shared/Placeholder": {
			Placeholder: (props) => jsx.jsx("placeholder", props),
		},
		"widget/shared/PopupWindow": {
			PopupWindow: (props) => {
				window = jsx.jsx("window", props)
				window.visible = true
				window.set_requested_visible = (visible) => {
					window_calls.push(`requested ${visible}`)
				}
				window.hide = () => window_calls.push("hide")
				gnim.onCleanup(() => {
					window = null
				})
				return window
			},
		},
		"../PanelButton": {
			PanelButton: (props) => jsx.jsx("panel-button", props),
		},
		"./search": await load_module("widget/Bar/components/Launcher/search.ts"),
		"$lib/app": { default: { get_window: () => window } },
		"$lib/app_launch": {
			launch_app: (app) => {
				launched.push(app)
				return Promise.resolve(launch_result)
			},
		},
		"$lib/time": {
			debounce: (delay, callback) => {
				assert.equal(delay, 0)
				let pending: fake_timer | null = null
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
		},
		"$service/application_catalog": { applications },
		"$lib/icons": await load_module("lib/icons.ts"),
		"style/runtime_css": { scaled_token_overrides: () => "" },
		"$shell/options": {
			shows_favorites: (location: string, surface: string) =>
				location === surface || location === "both",
			slide_for_position: (value: string) =>
				value.startsWith("bottom") ? 4 : 5,
			default: {
				launcher: {
					position,
					scale: gnim.createComputed(() => 1),
					margin: gnim.createComputed(() => 0),
					apps: { max },
				},
				transition: { duration },
				favorites: { location },
				bar: { launcher: { icon: "icon" } },
			},
			scale_factor: () => 1,
		},
	}

	const { Launcher } = await load_module(
		"widget/Bar/components/Launcher/index.tsx",
		imports,
	)
	if (!empty)
		set_catalog([
			apps("a.desktop", "Ab", "old"),
			apps("b.desktop", "Ba"),
			apps("c.desktop", "Ab"),
		])

	const root = mount(() => Launcher.Window())
	const visit = (node): fake_node[] => nodes(node)
	assert.equal(entry.text, "")
	assert.equal(text_notifications, 0)
	assert.equal(entry.get_parent(), entry.parent)
	assert.equal(entry.parent.children.includes(entry), true)
	const rows = () =>
		new Map(
			visit(window)
				.filter((node) => node.type === "revealer" && node.props.name)
				.map((node) => [node.props.name, node]),
		)
	return {
		Launcher,
		entry: () => entry,
		window_calls,
		set_favorites,
		favorite_rows: () =>
			visit(window)
				.find((node) => node.cssClasses?.includes("quicklaunch"))
				?.children.filter((node) => node.type === "button") ?? [],
		set_launch_result: (value) => {
			launch_result = value
		},
		query: (value) => entry.set_text(value),
		set_catalog,
		set_max,
		set_position,
		apps,
		activate: () => entry.emit("activate"),
		set_duration,
		get rows() {
			return rows()
		},
		descendants: visit,
		window,
		text_notifications: () => text_notifications,
		launched,
		result_reparents: () => result_reparents,
		run_idle: () => {
			for (const timer of timers.splice(0))
				if (!timer.cancelled) timer.callback()
		},
		settle: () => {
			for (let i = 0; i < 3; i++)
				for (const row of rows().values()) row.finish()
		},
		visible: () => [...rows().values()].filter((row) => row.get_reveal_child()),
		siblings: () =>
			[...rows().values()][0].parent.children.filter(
				(child) => child.type === "revealer",
			),
		order: () => {
			const result_box = [...rows().values()][0].parent
			return result_box.children.filter(
				(child) => child.type === "revealer" && child.get_reveal_child(),
			)
		},
		label: (row) =>
			row.children[0].children[0].children[1].children[0].children[2].label,
		title: (row) =>
			row.children[0].children[0].children[1].children[0].children[1]
				.children[0].label,
		icon: (row) =>
			row.children[0].children[0].children[1].children[0].children[0].icon,
		cleanup: root.dispose,
	}
}

test("unmatched catalog entries stay cold until their first match", async () => {
	for (const bottom of [false, true]) {
		const fixture = await launcher_fixture({ bottom, empty: true })
		const narrow = fixture.apps("one", "One")
		const wide = fixture.apps("two", "Widest installed application title")
		fixture.set_catalog([narrow, wide])
		fixture.query("one")
		const seen = fixture.rows.get(narrow.get_entry())!
		const unseen = fixture.rows.get(wide.get_entry())!
		const buttons = (row) =>
			fixture.descendants(row).filter((node) => node.type === "button")
		assert.equal(buttons(seen).length, 1)
		assert.equal(buttons(unseen).length, 0)
		assert.equal(fixture.title(seen), narrow.name)

		fixture.query("nothing")
		assert.deepEqual(fixture.visible(), [])
		assert.equal(buttons(unseen).length, 0)
		fixture.query("widest")
		assert.equal(buttons(unseen).length, 1)
		assert.equal(fixture.title(unseen), wide.name)
		fixture.cleanup()
	}
})

test("retained rows never move on rank changes and shortcuts follow visual order", async () => {
	const fixture = await launcher_fixture()
	assert.equal(fixture.text_notifications(), 0)
	const [a, b, c] = [...fixture.rows.values()]
	for (const row of [a, b, c]) assert.deepEqual(row.children[0].children, [])

	fixture.query("a")
	const mounted = b.children[0].children[0]
	assert.ok(mounted.children[1].cssClasses.includes("app-item"))
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	assert.deepEqual([a, c, b].map(fixture.label), ["󰘳 1", "󰘳 2", "󰘳 3"])
	fixture.settle()
	assert.equal(fixture.icon(a), "old")

	const persistent_history = [a, b, c].map((row) => row.reveal_history.length)
	fixture.query("b")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	for (const [index, row] of [a, b, c].entries()) {
		assert.equal(row.get_reveal_child(), true)
		assert.equal(row.get_child_revealed(), true)
		assert.deepEqual(row.reveal_history.slice(persistent_history[index]), [])
	}

	fixture.settle()
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	assert.deepEqual([a, c, b].map(fixture.label), ["󰘳 1", "󰘳 2", "󰘳 3"])

	fixture.window.props.on_key(1, 8)
	assert.equal(fixture.launched[0].get_entry(), "a.desktop")
	fixture.activate()
	assert.equal(fixture.launched[1].get_entry(), "a.desktop")
	assert.equal(fixture.rows.size, 3)

	fixture.query("ab")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop"],
	)
	assert.equal(b.get_reveal_child(), false)
	assert.equal(b.get_child_revealed(), true)
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	assert.deepEqual(
		[a, c].map((row) => row.reveal_history),
		[[true], [true]],
	)

	fixture.settle()
	assert.equal(b.get_child_revealed(), false)

	fixture.query("b")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["b.desktop", "a.desktop", "c.desktop"],
	)
	assert.equal(b.get_reveal_child(), true)
	assert.equal(b.children[0].children[0], mounted)
	assert.equal(b.get_child_revealed(), false)
	assert.deepEqual(
		[a, c].map((row) => row.reveal_history),
		[[true], [true]],
	)

	fixture.query("zz")
	assert.equal(fixture.visible().length, 0)

	fixture.cleanup()
	assert.deepEqual(
		[a, b, c].map((row) => row.handler_count()),
		[0, 0, 0],
	)
})

test("rapid query cancellation, max changes and catalog replacement keep the query", async () => {
	const fixture = await launcher_fixture({ bottom: true })
	const [a, b, c] = [...fixture.rows.values()]
	fixture.query("a")
	fixture.settle()
	fixture.query("b")
	fixture.query("a")
	fixture.settle()
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["b.desktop", "c.desktop", "a.desktop"],
	)
	assert.deepEqual([b, c, a].map(fixture.label), ["󰘳 1", "󰘳 2", "󰘳 3"])

	fixture.set_max(1)
	fixture.settle()
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop"],
	)

	const replacement = fixture.apps("a.desktop", "Ab", "new")
	const reparents = fixture.result_reparents()
	fixture.set_catalog([replacement, fixture.apps("d.desktop", "Ac")])
	assert.ok(fixture.result_reparents() > reparents)

	fixture.run_idle()
	fixture.settle()
	assert.equal(fixture.rows.get("a.desktop"), a)
	assert.equal(fixture.icon(a), "new")
	assert.equal(fixture.visible().length, 1)
	assert.equal(fixture.order()[0], a)

	fixture.set_max(2)
	fixture.settle()
	assert.equal(fixture.visible().length, 2)

	fixture.set_position("top-center")
	fixture.settle()
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "d.desktop"],
	)
	assert.deepEqual(fixture.order().map(fixture.label), ["󰘳 1", "󰘳 2"])
	assert.notEqual(fixture.rows.get("a.desktop"), a)
	assert.equal(fixture.rows.get("a.desktop")!.transitionType, 5)
	fixture.cleanup()
})

test("legacy zero uses nine results and configured counts above nine are preserved", async () => {
	const fixture = await launcher_fixture()
	fixture.set_catalog(
		Array.from({ length: 20 }, (_value, index) =>
			fixture.apps(
				`entry-${index}.desktop`,
				`Match ${String(index).padStart(2, "0")}`,
			),
		),
	)
	fixture.set_max(0)
	fixture.query("match")
	fixture.run_idle()
	fixture.settle()
	assert.equal(fixture.visible().length, 9)

	fixture.set_max(15)
	fixture.settle()
	assert.equal(fixture.visible().length, 15)
	assert.equal(fixture.label(fixture.order()[9]), "")
	fixture.cleanup()
})

test("zero-duration reshuffling keeps every matching app revealed", async () => {
	const fixture = await launcher_fixture()
	fixture.set_duration(0)
	fixture.query("a")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)

	fixture.query("b")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	assert.equal(fixture.visible().length, 3)
	assert.deepEqual(
		[...fixture.rows.values()].map((row) => row.reveal_history),
		[[true], [true], [true]],
	)

	fixture.query("ab")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop"],
	)
	fixture.cleanup()
})

test("an interrupted row with positive height reverses without changing siblings", async () => {
	const fixture = await launcher_fixture()
	fixture.query("a")
	fixture.settle()

	fixture.query("ab")
	const b = fixture.rows.get("b.desktop")!
	b.height = 24
	fixture.query("b")
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	assert.equal(b.get_reveal_child(), true)
	assert.deepEqual(fixture.order().map(fixture.label), ["󰘳 1", "󰘳 2", "󰘳 3"])

	fixture.query("ab")
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)
	fixture.cleanup()
})

test("catalog metadata and order refresh never reparent established or closing rows", async () => {
	const fixture = await launcher_fixture()
	const [a, b, c] = [...fixture.rows.values()]
	fixture.query("a")
	fixture.settle()
	fixture.query("ab")

	const before = fixture.result_reparents()
	const order = [a, c, b]
	const replacements = [
		fixture.apps("b.desktop", "Ba", "new-b"),
		fixture.apps("c.desktop", "Ab", "new-c"),
		fixture.apps("a.desktop", "Ab refreshed", "new-a"),
	]
	fixture.set_catalog(replacements)
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		order.map((row) => row.props.name),
	)
	assert.equal(fixture.result_reparents(), before)
	assert.deepEqual(fixture.siblings(), order)
	assert.equal(b.get_child_revealed(), true)
	assert.equal(b.get_reveal_child(), false)
	assert.equal(fixture.icon(a), "new-a")
	assert.equal(fixture.icon(c), "new-c")
	assert.equal(fixture.title(a), "Ab refreshed")
	assert.deepEqual(fixture.order().map(fixture.label), ["󰘳 1", "󰘳 2"])

	fixture.run_idle()
	assert.deepEqual(fixture.siblings(), order)
	assert.equal(fixture.result_reparents(), before)

	fixture.set_catalog([...replacements].reverse())
	assert.deepEqual(fixture.siblings(), order)
	assert.equal(fixture.result_reparents(), before)

	fixture.run_idle()
	assert.deepEqual(fixture.siblings(), order)

	fixture.activate()
	assert.equal(fixture.launched[0], replacements[2])

	fixture.window.props.on_key(2, 8)
	assert.equal(fixture.launched[1], replacements[1])
	fixture.cleanup()
})

test("catalog metadata updates mounted rows while orientation remounts results", async () => {
	const fixture = await launcher_fixture()
	fixture.query("a")
	const row = fixture.rows.get("a.desktop")!
	const result_box = row.parent
	fixture.settle()

	const replacement = fixture.apps("a.desktop", "Changed", "new-icon")
	fixture.set_catalog([
		replacement,
		fixture.apps("b.desktop", "Ba"),
		fixture.apps("c.desktop", "Ab"),
	])
	fixture.run_idle()
	assert.equal(fixture.rows.get("a.desktop"), row)
	assert.equal(row.parent, result_box)
	assert.equal(fixture.icon(row), "new-icon")
	assert.equal(fixture.title(row), "Changed")

	const notifications = fixture.text_notifications()
	fixture.set_position("bottom-center")
	const flipped = fixture.rows.get("a.desktop")!
	assert.notEqual(flipped, row)
	assert.notEqual(flipped.parent, result_box)
	assert.equal(row.handler_count(), 0)
	assert.equal(fixture.entry().text, "a")
	assert.equal(fixture.text_notifications(), notifications)
	fixture.query("changed")
	assert.equal(flipped.get_reveal_child(), true)
	assert.equal(fixture.icon(flipped), "new-icon")
	assert.equal(flipped.transitionType, 4)
	fixture.cleanup()
})

test("a reloaded favorite launches the new application for the same desktop ID", async () => {
	const fixture = await launcher_fixture()
	fixture.set_favorites([fixture.apps("same.desktop", "Old")])
	const next = fixture.apps("same.desktop", "New")
	fixture.set_favorites([next])
	const row = fixture.favorite_rows()[0]
	assert.equal(row.tooltipText, "New")
	row.emit("clicked")
	assert.equal(fixture.launched[0], next)
	fixture.cleanup()
})

test("alt digit shortcuts launch ranked results or favorites and ignore everything else", async () => {
	const fixture = await launcher_fixture()
	const favorites = [
		fixture.apps("f1.desktop", "Fav one"),
		fixture.apps("f2.desktop", "Fav two"),
	]
	fixture.set_favorites(favorites)
	fixture.window.props.on_key(2, 0)
	assert.deepEqual(fixture.launched, [])
	fixture.window.props.on_key(2, 8)
	assert.deepEqual(fixture.launched, [favorites[1]])

	fixture.window.props.on_key(99, 8)
	assert.deepEqual(fixture.launched, [favorites[1]])

	fixture.query("zz")
	fixture.window.props.on_key(1, 8)
	fixture.activate()
	assert.deepEqual(fixture.launched, [favorites[1]])

	fixture.query("a")
	fixture.window.props.on_key(9, 8)
	assert.deepEqual(fixture.launched, [favorites[1]])

	fixture.window.props.on_key(3, 8)
	const launched: { get_entry(): string }[] = fixture.launched
	assert.equal(launched[1].get_entry(), "b.desktop")
	assert.deepEqual(fixture.window_calls, ["hide", "hide"])
	fixture.cleanup()
})

test("a failed launch is logged after the window hides", async (t) => {
	const errors: unknown[][] = []
	const fixture = await launcher_fixture()
	t.mock.method(console, "error", (...args) => {
		if (String(args[0]).startsWith("launcher")) errors.push(args)
	})

	const failure = new Error("exec")
	fixture.set_launch_result(result.err(failure))
	fixture.query("b")
	fixture.activate()
	assert.deepEqual(fixture.window_calls, ["hide"])

	await tick()
	assert.deepEqual(errors, [
		["launcher: Could not launch application", failure],
	])
	fixture.cleanup()
})

test("search queries open the launcher on request and closing clears the query", async () => {
	const fixture = await launcher_fixture()
	fixture.Launcher.set_search_query("ab")
	assert.deepEqual(fixture.window_calls, ["requested true"])
	assert.equal(fixture.entry().text, "ab")
	assert.deepEqual(
		fixture.order().map((row) => row.props.name),
		["a.desktop", "c.desktop"],
	)

	fixture.Launcher.set_search_query("b")
	assert.deepEqual(fixture.window_calls, ["requested true", "requested true"])
	assert.equal(fixture.entry().text, "b")

	fixture.window.visible = false
	fixture.window.emit("notify::visible")
	assert.equal(fixture.entry().text, "")
	assert.equal(fixture.visible().length, 0)

	fixture.cleanup()
	fixture.Launcher.set_search_query("a")
	assert.deepEqual(fixture.window_calls, ["requested true", "requested true"])
})

test("repopulating an empty catalog resolves each added row from the new map", async () => {
	const fixture = await launcher_fixture({ empty: true })
	const first = fixture.apps("a.desktop", "Alpha")
	fixture.set_catalog([first])
	fixture.set_catalog([first, fixture.apps("b.desktop", "Beta")])
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "b.desktop"],
	)
	fixture.cleanup()
})

test("catalog membership changes add rows after the existing visual order", async () => {
	const fixture = await launcher_fixture()
	fixture.query("a")
	fixture.settle()
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)

	const first_reparents = fixture.result_reparents()
	fixture.set_catalog([
		fixture.apps("b.desktop", "Ba"),
		fixture.apps("a.desktop", "Ab"),
		fixture.apps("c.desktop", "Ab"),
		fixture.apps("d.desktop", "Ad"),
	])
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "c.desktop", "d.desktop", "b.desktop"],
	)
	assert.equal(fixture.result_reparents() - first_reparents, 4)
	const removed = fixture.rows.get("c.desktop")!
	const second_reparents = fixture.result_reparents()

	fixture.set_catalog([
		fixture.apps("b.desktop", "Ba"),
		fixture.apps("a.desktop", "Ab"),
		fixture.apps("e.desktop", "Ae"),
		fixture.apps("d.desktop", "Ad"),
	])
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "d.desktop", "e.desktop", "b.desktop"],
	)
	assert.equal(fixture.result_reparents() - second_reparents, 4)
	assert.equal(removed.parent, null)
	assert.equal(removed.get_parent(), null)
	assert.equal(fixture.descendants(fixture.window).includes(removed), false)
	fixture.cleanup()
})

test("a collapsing row that still has height is never reordered", async () => {
	const fixture = await launcher_fixture()
	fixture.query("a")
	fixture.settle()
	fixture.query("ab")
	fixture.settle()
	const b = fixture.rows.get("b.desktop")!
	assert.equal(b.get_child_revealed(), false)

	b.height = 12
	fixture.query("b")
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["a.desktop", "c.desktop", "b.desktop"],
	)

	b.height = 0
	fixture.query("ab")
	fixture.settle()
	fixture.query("b")
	assert.deepEqual(
		fixture.siblings().map((row) => row.props.name),
		["b.desktop", "a.desktop", "c.desktop"],
	)
	fixture.cleanup()
})

test("shortcut numbers follow the box order after an idle refresh", async () => {
	const fixture = await launcher_fixture()
	fixture.query("a")
	fixture.settle()
	const [a, c, b] = fixture.siblings()
	assert.deepEqual([a, c, b].map(fixture.label), ["󰘳 1", "󰘳 2", "󰘳 3"])

	const box = a.parent
	box.children = [c, a, b]
	fixture.set_catalog([
		fixture.apps("a.desktop", "Ab", "old"),
		fixture.apps("b.desktop", "Ba"),
		fixture.apps("c.desktop", "Ab"),
	])
	fixture.run_idle()
	assert.deepEqual([c, a, b].map(fixture.label), ["󰘳 1", "󰘳 2", "󰘳 3"])

	fixture.activate()
	assert.equal(fixture.launched[0].get_entry(), "c.desktop")
	fixture.cleanup()
})
