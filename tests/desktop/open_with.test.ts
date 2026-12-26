import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import {
	create_jsx,
	gnim,
	mount,
	nodes,
	push_idle,
	tick,
	type node,
} from "../helpers.ts"

type app_spec = {
	id: string | null
	name?: string | null
	description?: string | null
	executable?: string | null
	show?: boolean
	launch?: boolean | "throw"
	last_used?: boolean | "throw"
	default?: boolean | "throw"
}

async function open_with_fixture(t) {
	const events: unknown[][] = []
	const idles: (() => void)[] = []
	const execs: { argv: string[]; fail: boolean }[] = []
	let exec_fails = false
	let window: (node & { present(): void; hide(): void }) | null = null
	let window_builds = 0
	let dispose: (() => void) | null = null
	const queried = new Map<string, string | null | Promise<string>>()
	const guesses = new Map<string, string | null>()
	const not_found = new Error("not found")
	const removed = new Set<string>()
	const deselected = new Set<string>()
	const desktop_interaction = {
		generation: 0,
		selected: {
			peek: () => ({ includes: (path: string) => !deselected.has(path) }),
		},
	}
	const recommended: app_spec[] = []
	const all: app_spec[] = []
	const defaults = new Map<string, string>()

	function app_info(spec: app_spec) {
		const outcome = (value: boolean | "throw" | undefined, label: string) => {
			if (value === "throw") throw new Error(`${label} threw`)
			return value ?? true
		}
		return {
			get_id: () => spec.id,
			get_name: () => (spec.name === undefined ? spec.id : spec.name),
			get_description: () => spec.description ?? null,
			get_executable: () => spec.executable ?? null,
			get_icon: () => null,
			should_show: () => spec.show ?? true,
			launch: (files) => {
				events.push(["launch", spec.id, files.map((file) => file.path)])
				return outcome(spec.launch, "launch")
			},
			set_as_last_used_for_type: (type) => {
				events.push(["last_used", spec.id, type])
				return outcome(spec.last_used, "last_used")
			},
			set_as_default_for_type: (type) => {
				events.push(["default", spec.id, type])
				return outcome(spec.default, "default")
			},
		}
	}

	function make(type, props: Record<string, any> = {}) {
		if (type === "Window") {
			window_builds++
			window = {
				type,
				props,
				visible: false,
				present() {
					this.visible = true
					events.push(["present", this])
				},
				hide: () => {
					if (!window?.visible) return
					window.visible = false
					window.emit("hide")
					events.push(["hide"])
				},
			}
			return window
		}
		if (type === "entry")
			return {
				type,
				props,
				grab_focus: () => events.push(["focus"]),
			}
		return { type, props }
	}
	const jsx = create_jsx(make)

	const imports = {
		"$lib/app": {
			default: {
				get_window: (name) => {
					assert.equal(name, "desktop-open-with")
					return window
				},
			},
		},
		ags: { ...gnim },
		"ags/gtk4": {
			Gdk: { KEY_Escape: 0xff1b },
			Gtk: {
				Align: { CENTER: 3 },
				Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
				Justification: { CENTER: 2 },
				PolicyType: { NEVER: 2 },
				Window: "Window",
				EventControllerKey: "keys",
				ScrolledWindow: "scrolled",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"ags/process": {
			execAsync: async (argv) => {
				execs.push({ argv, fail: exec_fails })
				if (exec_fails) throw new Error("gio failed")
				return ""
			},
		},
		"$lib/time": { idle: push_idle(idles) },
		"$lib/files": { is_not_found_error: (error) => error === not_found },
		"../desktop_model": {
			desktop_interaction,
			desktop_file_by_path: (path) =>
				removed.has(path) ? undefined : { path },
		},
		"gi://Gio": {
			default: {
				AppInfo: {
					get_recommended_for_type: () => recommended.map(app_info),
					get_all_for_type: () => all.map(app_info),
					get_default_for_type: (type) => {
						const id = defaults.get(type)
						return id === undefined ? null : { get_id: () => id }
					},
				},
				File: {
					new_for_path: (path) => ({
						path,
						get_path: () => path,
						query_info_async: async (
							attributes,
							flags,
							priority,
							cancellable,
						) => {
							assert.deepEqual(
								[attributes, flags, priority, cancellable],
								["standard::content-type", 0, 0, null],
							)
							const value = await queried.get(path)
							if (value === "throw") throw new Error("query failed")
							return { get_content_type: () => value ?? null }
						},
					}),
				},
				FileQueryInfoFlags: { NONE: 0 },
				content_type_guess: (path) => [guesses.get(path) ?? null],
				content_type_get_description: (type) => `about ${type}`,
			},
		},
		"gi://GLib": {
			default: {
				PRIORITY_DEFAULT: 0,
				markup_escape_text: (text) =>
					text.replace(
						/[&<>"']/g,
						(character) =>
							({
								"&": "&amp;",
								"<": "&lt;",
								">": "&gt;",
								'"': "&quot;",
								"'": "&apos;",
							})[character],
					),
			},
		},
		"gi://Pango": { default: { EllipsizeMode: { END: 3 } } },

		"widget/shared/Placeholder": {
			Placeholder: (props) => jsx.jsx("placeholder", props),
		},

		"$lib/windowing": {
			ensure_window: (name: string, build: () => unknown) => {
				assert.equal(name, "desktop-open-with")
				if (window) return window
				const mounted = mount(build)
				dispose = mounted.dispose
				return mounted.tree
			},
		},
	}

	const { DesktopOpenWith } = await load_module(
		"widget/Desktop/components/OpenWith.tsx",
		imports,
	)
	t.after(() => dispose?.())

	const tree = () => {
		assert.ok(window)
		return window
	}

	const button = (label: string) =>
		nodes(tree()).find((item) => item.props.label === label)
	const rows = () =>
		nodes(tree(), "button").filter((item) =>
			String(item.class).includes("app-option"),
		)

	const sections = () =>
		nodes(tree())
			.filter((item) => item.props.class === "section")
			.map((item) => [item.props.label, item.visible])
	return {
		DesktopOpenWith,
		events,
		idles,
		execs,
		queried,
		guesses,
		not_found,
		removed,
		deselected,
		desktop_interaction,
		recommended,
		all,
		defaults,
		tree,
		button,
		rows,
		sections,
		get window_builds() {
			return window_builds
		},
		set_exec_fails: (value: boolean) => {
			exec_fails = value
		},
	}
}

function row_label(row: node) {
	return nodes(row, "label")[0].props.label
}

function selected_rows(rows: node[]) {
	return rows
		.filter((row) => String(row.class).includes("selected"))
		.map(row_label)
}

function log_errors(t) {
	const logged: string[][] = []
	t.mock.method(console, "error", (tag, error) => {
		if (String(tag).startsWith("desktop."))
			logged.push([tag, error instanceof Error ? error.message : error])
	})
	return logged
}

test("open lists recommended apps then visible others sorted, preselecting the listed default", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.queried.set("/d/a&b.txt", "text/plain")
	fixture.recommended.push({ id: "editor.desktop", name: "Editor" })
	fixture.all.push(
		{ id: "editor.desktop", name: "Editor" },
		{ id: "zed.desktop", name: "Zed" },
		{ id: "hidden.desktop", name: "Hidden", show: false },
		{ id: "atom.desktop", name: "Atom" },
	)
	fixture.defaults.set("text/plain", "zed.desktop")
	await fixture.DesktopOpenWith.open("/d/a&b.txt")
	assert.deepEqual(
		fixture.events.map(([event]) => event),
		["present"],
	)
	assert.deepEqual(fixture.rows().map(row_label), ["Editor", "Atom", "Zed"])
	assert.deepEqual(selected_rows(fixture.rows()), ["Zed"])
	assert.deepEqual(fixture.sections(), [
		["Recommended Apps", true],
		["Other Apps", true],
	])

	const prompt = nodes(fixture.tree()).find(
		(item) => item.props.class === "prompt",
	)
	assert.equal(prompt.label, "Choose an app to open <b>a&amp;b.txt</b>")
	const detail = nodes(fixture.tree()).find(
		(item) => item.props.class === "detail",
	)
	assert.equal(detail.label, "about text/plain")
	assert.equal(fixture.button("Open").sensitive, true)

	for (const run of fixture.idles) run()
	assert.equal(fixture.events.at(-1)?.[0], "focus")
})

test("an unlisted default falls back to the first recommended app, or to nothing", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.queried.set("/d/a", "text/plain")
	fixture.recommended.push({ id: "first.desktop" }, { id: "second.desktop" })
	fixture.defaults.set("text/plain", "elsewhere.desktop")
	await fixture.DesktopOpenWith.open("/d/a")
	assert.deepEqual(selected_rows(fixture.rows()), ["first.desktop"])

	fixture.recommended.length = 0
	await fixture.DesktopOpenWith.open("/d/a")
	assert.deepEqual(fixture.rows(), [])
	assert.equal(fixture.button("Open").sensitive, false)
	assert.deepEqual(fixture.sections(), [
		["Recommended Apps", false],
		["Other Apps", false],
	])
	assert.equal(
		fixture.events.filter((event) => event[0] === "present").length,
		2,
	)
})

test("content types come from the file, then a guess, then octet-stream", async (t) => {
	const fixture = await open_with_fixture(t)
	const description = () =>
		nodes(fixture.tree()).find((item) => item.props.class === "detail").label
	fixture.queried.set("/d/a", "text/plain")
	await fixture.DesktopOpenWith.open("/d/a")
	assert.equal(description(), "about text/plain")

	fixture.queried.set("/d/b.png", "throw")
	fixture.guesses.set("/d/b.png", "image/png")
	await fixture.DesktopOpenWith.open("/d/b.png")
	assert.equal(description(), "about image/png")

	fixture.queried.set("/d/c", null)
	fixture.guesses.set("/d/c", "text/guess")
	await fixture.DesktopOpenWith.open("/d/c")
	assert.equal(description(), "about text/guess")

	await fixture.DesktopOpenWith.open("/d/unknown")
	assert.equal(description(), "about application/octet-stream")
})

test("search filters names and details and shows the empty placeholder", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.recommended.push({
		id: "a.desktop",
		name: "Alpha",
		description: "Edits text",
	})
	fixture.all.push({ id: "b.desktop", name: "Beta", executable: "beta-bin" })
	await fixture.DesktopOpenWith.open("/d/x")
	const entry = nodes(fixture.tree(), "entry")[0]
	const placeholder = nodes(fixture.tree(), "placeholder")[0]

	entry.props.onNotifyText({ text: "  TEXT " })
	assert.deepEqual(fixture.rows().map(row_label), ["Alpha"])

	entry.props.onNotifyText({ text: "ALPHA" })
	assert.deepEqual(fixture.rows().map(row_label), ["Alpha"])

	entry.props.onNotifyText({ text: "bin" })
	assert.deepEqual(fixture.rows().map(row_label), ["Beta"])
	const open = fixture.button("Open")
	assert.equal(open.sensitive, false)

	open.props.onClicked()
	assert.equal(
		fixture.events.some(([event]) => event === "launch"),
		false,
	)

	entry.props.onNotifyText({ text: "" })
	assert.equal(open.sensitive, true)
	assert.equal(placeholder.visible, false)

	entry.props.onNotifyText({ text: "nothing" })
	assert.deepEqual(fixture.rows(), [])
	assert.equal(placeholder.visible, true)

	await fixture.DesktopOpenWith.open("/d/x")
	assert.equal(entry.text, "")
	assert.deepEqual(fixture.rows().map(row_label), ["Alpha", "Beta"])
})

test("entries fall back to placeholder ids, names and details", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.recommended.push(
		{ id: null, name: "Named" },
		{ id: null, name: null },
	)
	await fixture.DesktopOpenWith.open("/d/x")
	assert.deepEqual(fixture.rows().map(row_label), ["Named", "Unknown"])

	fixture.rows()[1].props.onClicked()
	assert.deepEqual(selected_rows(fixture.rows()), ["Unknown"])

	fixture.rows()[0].props.onClicked()
	assert.deepEqual(selected_rows(fixture.rows()), ["Named"])

	const entry = nodes(fixture.tree(), "entry")[0]
	entry.props.onNotifyText({ text: "undefined" })
	assert.deepEqual(fixture.rows(), [])
	entry.props.onNotifyText({ text: "unknown" })
	assert.deepEqual(fixture.rows().map(row_label), ["Unknown"])
	fixture.rows()[0].props.onClicked()
	fixture.button("Open").props.onClicked()
	assert.deepEqual(fixture.events.at(-3), ["launch", null, ["/d/x"]])
})

test("open launches the selection, records it and hides; escape and cancel hide", async (t) => {
	const fixture = await open_with_fixture(t)
	const logged = log_errors(t)
	fixture.queried.set("/d/a", "text/plain")
	fixture.recommended.push({ id: "editor.desktop" })
	await fixture.DesktopOpenWith.open("/d/a")
	fixture.events.length = 0
	fixture.button("Open").props.onClicked()
	assert.deepEqual(fixture.events, [
		["launch", "editor.desktop", ["/d/a"]],
		["last_used", "editor.desktop", "text/plain"],
		["hide"],
	])
	assert.deepEqual(logged, [])
	assert.equal(fixture.tree().visible, false)
	assert.deepEqual(fixture.rows(), [])

	fixture.events.length = 0
	await fixture.DesktopOpenWith.open("/d/a")
	const keys = nodes(fixture.tree(), "keys")[0]
	assert.equal(keys.props.onKeyPressed(null, 65), false)
	assert.equal(fixture.tree().visible, true)
	assert.equal(keys.props.onKeyPressed(null, 0xff1b), true)
	assert.equal(fixture.tree().visible, false)
	assert.deepEqual(fixture.rows(), [])

	await fixture.DesktopOpenWith.open("/d/a")
	fixture.button("Cancel").props.onClicked()
	assert.equal(fixture.tree().visible, false)
	assert.deepEqual(fixture.rows(), [])
	assert.equal(fixture.events.filter(([event]) => event === "hide").length, 2)
})

test("open with nothing selected does nothing", async (t) => {
	const fixture = await open_with_fixture(t)
	const logged = log_errors(t)
	await fixture.DesktopOpenWith.open("/d/a")
	fixture.events.length = 0
	fixture.button("Open").props.onClicked()
	assert.deepEqual(fixture.events, [])
	assert.deepEqual(logged, [])
})

test("a failed launch is logged and keeps the dialog open", async (t) => {
	const fixture = await open_with_fixture(t)
	const logged = log_errors(t)
	fixture.recommended.push(
		{ id: "throws.desktop", launch: "throw" },
		{ id: "refuses.desktop", launch: false },
	)
	await fixture.DesktopOpenWith.open("/d/a")

	fixture.events.length = 0
	fixture.button("Open").props.onClicked()
	fixture.rows()[1].props.onClicked()
	fixture.button("Open").props.onClicked()
	assert.deepEqual(fixture.events, [
		["launch", "throws.desktop", ["/d/a"]],
		["launch", "refuses.desktop", ["/d/a"]],
	])
	assert.deepEqual(logged, [
		["desktop.open_with: Failed to launch /d/a", "launch threw"],
		["desktop.open_with: Failed to launch /d/a", "launch returned false"],
	])
})

test("a failed last-used record is logged but still hides", async (t) => {
	const fixture = await open_with_fixture(t)
	const logged = log_errors(t)
	fixture.recommended.push(
		{ id: "throws.desktop", last_used: "throw" },
		{ id: "refuses.desktop", last_used: false },
	)
	await fixture.DesktopOpenWith.open("/d/a")
	fixture.button("Open").props.onClicked()
	assert.deepEqual(fixture.rows(), [])

	await fixture.DesktopOpenWith.open("/d/a")
	fixture.rows()[1].props.onClicked()
	fixture.button("Open").props.onClicked()
	assert.deepEqual(logged, [
		[
			"desktop.open_with: Failed to record last used application",
			"last_used threw",
		],
		[
			"desktop.open_with: Failed to record last used application",
			"operation returned false",
		],
	])
	assert.equal(fixture.events.filter((event) => event[0] === "hide").length, 2)
})

test("always use sets the default, falling back to gio mime for desktop ids", async (t) => {
	const fixture = await open_with_fixture(t)
	const logged = log_errors(t)
	fixture.queried.set("/d/a", "text/plain")
	fixture.recommended.push(
		{ id: "set.desktop" },
		{ id: "refuses.desktop", default: false },
		{ id: "throws.desktop", default: "throw" },
		{ id: "refuses-app", default: false },
		{ id: "throws-app", default: "throw" },
	)

	const always = () => nodes(fixture.tree(), "switch")[0]
	const choose = async (index: number) => {
		await fixture.DesktopOpenWith.open("/d/a")
		fixture.rows()[index].props.onClicked()
		always().props.onNotifyActive({ active: true })
		assert.equal(always().active, true)
		fixture.button("Open").props.onClicked()
	}

	await fixture.DesktopOpenWith.open("/d/a")
	fixture.events.length = 0
	fixture.button("Open").props.onClicked()
	assert.equal(
		fixture.events.some((event) => event[0] === "default"),
		false,
	)

	fixture.events.length = 0
	await choose(0)
	assert.deepEqual(fixture.events.slice(-3), [
		["last_used", "set.desktop", "text/plain"],
		["default", "set.desktop", "text/plain"],
		["hide"],
	])

	await choose(1)
	await choose(2)
	fixture.set_exec_fails(true)
	await choose(1)
	await tick()
	assert.deepEqual(fixture.execs, [
		{ argv: ["gio", "mime", "text/plain", "refuses.desktop"], fail: false },
		{ argv: ["gio", "mime", "text/plain", "throws.desktop"], fail: false },
		{ argv: ["gio", "mime", "text/plain", "refuses.desktop"], fail: true },
	])
	assert.deepEqual(logged, [
		["desktop.open_with: Failed to set default for text/plain", "gio failed"],
	])

	logged.length = 0
	await choose(3)
	await choose(4)
	assert.deepEqual(logged, [
		[
			"desktop.open_with: Failed to set default for text/plain",
			"set_as_default_for_type returned false",
		],
		[
			"desktop.open_with: Failed to set default for text/plain",
			"default threw",
		],
	])
	assert.equal(fixture.execs.length, 3)
})

test("a pending Open With yields to a newer interaction or a removed desktop path", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.queried.set("/d/a", "text/plain")
	const interrupted = fixture.DesktopOpenWith.open("/d/a")
	fixture.desktop_interaction.generation++
	await interrupted
	assert.equal(fixture.window_builds, 0)

	const deselected = fixture.DesktopOpenWith.open("/d/a")
	fixture.deselected.add("/d/a")
	await deselected
	assert.equal(fixture.window_builds, 0)
	fixture.deselected.clear()

	const removed = fixture.DesktopOpenWith.open("/d/a")
	fixture.removed.add("/d/a")
	await removed
	assert.equal(fixture.window_builds, 0)
	assert.equal(fixture.idles.length, 0)
})

test("Open With drops a missing file even before the desktop model refreshes", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.guesses.set("/d/gone.png", "image/png")
	const guess = t.mock.method(fixture.guesses, "get")
	fixture.queried.set("/d/gone.png", Promise.reject(fixture.not_found))
	await fixture.DesktopOpenWith.open("/d/gone.png")
	assert.equal(guess.mock.callCount(), 0)
	assert.equal(fixture.window_builds, 0)
	assert.equal(fixture.idles.length, 0)
})

test("an older MIME lookup cannot reopen a superseded file", async (t) => {
	const fixture = await open_with_fixture(t)
	fixture.recommended.push({ id: "viewer.desktop", name: "Viewer" })
	fixture.queried.set("/new", "image/png")
	let release
	fixture.queried.set(
		"/old",
		new Promise<string>((resolve) => {
			release = resolve
		}),
	)
	const first = fixture.DesktopOpenWith.open("/old")
	await fixture.DesktopOpenWith.open("/new")
	const prompt = () =>
		nodes(fixture.tree()).find((item) => item.props.class === "prompt").label
	const detail = () =>
		nodes(fixture.tree()).find((item) => item.props.class === "detail").label
	assert.equal(fixture.tree().visible, true)
	assert.equal(prompt(), "Choose an app to open <b>new</b>")
	assert.equal(detail(), "about image/png")
	assert.deepEqual(selected_rows(fixture.rows()), ["Viewer"])
	release("text/plain")
	await first
	assert.equal(prompt(), "Choose an app to open <b>new</b>")
	assert.equal(detail(), "about image/png")
	assert.deepEqual(selected_rows(fixture.rows()), ["Viewer"])
	assert.equal(
		fixture.events.filter(([event]) => event === "present").length,
		1,
	)
	fixture.button("Open").props.onClicked()
	assert.deepEqual(fixture.events.at(-3), [
		"launch",
		"viewer.desktop",
		["/new"],
	])
})

test("the window is built once and reused", async (t) => {
	const fixture = await open_with_fixture(t)
	await fixture.DesktopOpenWith.open("/d/a")
	const first = fixture.tree()
	assert.equal(first.visible, true)
	first.hide()
	assert.equal(first.visible, false)
	await fixture.DesktopOpenWith.open("/d/b")
	assert.equal(fixture.tree(), first)
	assert.equal(first.visible, true)
	assert.equal(fixture.window_builds, 1)
	assert.deepEqual(
		fixture.events.filter(([event]) => event === "present"),
		[
			["present", first],
			["present", first],
		],
	)
	assert.equal(
		nodes(first).find((item) => item.props.class === "prompt").label,
		"Choose an app to open <b>b</b>",
	)
	assert.equal(first.props.name, "desktop-open-with")
	assert.equal(first.props.hideOnClose, true)
})
