import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"

async function style_fixture({
	css_exists = true,
	monitor_error = null as Error | null,
} = {}) {
	const events: string[] = []
	const sources: (() => boolean)[] = []
	const subscribers: (() => void)[] = []
	const shutdown: (() => void)[] = []
	let watcher: (...args: unknown[]) => void = () => {}

	const monitor = {
		connect(signal: string, callback: (...args: unknown[]) => void) {
			assert.equal(signal, "changed")
			watcher = callback
			return 1
		},
		cancel() {
			events.push("cancel")
		},
	}

	let runtime_css = "a"
	let runtime_css_error: Error | null = null
	let static_provider: CssProvider | undefined

	class CssProvider {
		role = "unloaded"

		load_from_path(path: string) {
			assert.equal(this, static_provider)
			this.role = "static"
			events.push(`load ${this.role} ${path}`)
		}

		load_from_string(css: string) {
			this.role = "runtime"
			events.push(`string ${this.role} ${css}`)
		}
	}

	const imports = {
		"ags/gtk4": {
			Gtk: {
				CssProvider,
				STYLE_PROVIDER_PRIORITY_APPLICATION: 600,
				StyleContext: {
					add_provider_for_display: (_display, provider, priority) => {
						static_provider ??= provider
						events.push(`add ${provider.role} ${priority}`)
					},
				},
			},
			Gdk: { Display: { get_default: () => ({}) } },
		},
		"gi://Gio": {
			default: {
				FileMonitorFlags: { WATCH_MOVES: 8 },
				File: {
					new_for_path: (directory: string) => ({
						monitor_directory: (flags: number, cancellable: unknown) => {
							assert.equal(cancellable, null)
							if (monitor_error) throw monitor_error

							events.push(`watch ${directory} ${flags}`)
							return monitor
						},
					}),
				},
			},
		},
		"$lib/app": {
			default: {
				connect: (signal: string, callback: () => void) => {
					assert.equal(signal, "shutdown")
					shutdown.push(callback)
					return 1
				},
			},
		},
		"gi://GLib": {
			default: {
				PRIORITY_DEFAULT: 0,
				SOURCE_REMOVE: false,
				timeout_add: (
					priority: number,
					delay: number,
					callback: () => boolean,
				) => {
					assert.equal(priority, 0)
					assert.equal(delay, 20)
					sources.push(callback)
					return sources.length
				},
				getenv: () => "/styles",
				build_filenamev: (parts: string[]) => parts.join("/"),
				path_get_dirname: (path: string) =>
					path.slice(0, path.lastIndexOf("/")),
			},
		},
		"$lib/env": { default: { paths: { config: "/styles" } } },
		"$lib/files": { file_exists: () => css_exists },
		"$shell/options": {
			default: {
				scale: "scale",
				font: "font",
				theme: "theme",
				bar: { corners: "bar.corners" },
				hyprland: { gaps: "hyprland.gaps" },
				transition: { duration: "transition.duration" },
			},
		},
		"$lib/option_schema": {
			subscribe_options: (nodes: string[], callback) => {
				events.push(`subscribe ${nodes.join(",")}`)
				subscribers.push(callback)
			},
		},
		"./runtime_css": {
			build_runtime_css: () => {
				if (runtime_css_error) throw runtime_css_error
				return runtime_css
			},
		},
	}

	const files = await load_module("lib/files.ts", imports)
	const module = await load_module("style/index.ts", {
		...imports,
		"$lib/files": { ...imports["$lib/files"], watch_file: files.watch_file },
	})
	return {
		module,
		create_sheet() {
			css_exists = true
		},
		events,
		sources,
		change_option: () => subscribers.forEach((callback) => callback()),
		touch: (file: string, other: string | null = null) =>
			watcher(
				monitor,
				{ get_path: () => file },
				other === null ? null : { get_path: () => other },
				0,
			),
		shutdown: () => shutdown.forEach((callback) => callback()),
		set_runtime_css(css: string) {
			runtime_css = css
		},
		fail_runtime_css(error: Error | null) {
			runtime_css_error = error
		},
		run_sources() {
			while (sources.length) assert.equal(sources.shift()!(), false)
		},
	}
}

const css_path = "/styles/style/compile/main.css"

test("init loads the static sheet, the runtime sheet and watches for rebuilds", async () => {
	const state = await style_fixture()
	state.module.init_css()
	assert.deepEqual(state.events, [
		"subscribe scale,font,theme,bar.corners,hyprland.gaps,transition.duration",
		"add unloaded 600",
		`load static ${css_path}`,
		"string runtime a",
		"add runtime 600",
		"watch /styles/style/compile 8",
	])
})

test("option changes coalesce and only new CSS reloads the runtime provider", async () => {
	const state = await style_fixture()
	state.module.init_css()
	state.events.length = 0
	state.change_option()
	state.change_option()
	assert.equal(state.sources.length, 1)

	state.run_sources()
	assert.deepEqual(state.events, [])

	state.set_runtime_css("b")
	state.change_option()
	state.run_sources()
	assert.deepEqual(state.events, ["string runtime b"])
})

test("synchronous option changes load only the final CSS in one timeout", async () => {
	const state = await style_fixture()
	state.module.init_css()
	state.events.length = 0
	for (const value of ["x", "y", "z"]) {
		state.set_runtime_css(value)
		state.change_option()
		assert.equal(state.sources.length, 1)
	}
	assert.deepEqual(state.events, [])

	state.run_sources()
	assert.deepEqual(state.events, ["string runtime z"])
	assert.equal(state.sources.length, 0)
})

test("runtime CSS timeout propagates a failed update and can schedule again", async (t) => {
	const logged: unknown[][] = []
	t.mock.method(console, "error", (...args) => logged.push(args))
	const state = await style_fixture()
	state.module.init_css()
	state.events.length = 0
	const failed = new Error("invalid CSS")
	state.fail_runtime_css(failed)
	state.change_option()
	assert.throws(
		() => state.run_sources(),
		(error) => error === failed,
	)
	assert.deepEqual(logged, [])
	assert.equal(state.sources.length, 0)

	state.fail_runtime_css(null)
	state.set_runtime_css("b")
	state.change_option()
	state.run_sources()
	assert.deepEqual(state.events, ["string runtime b"])
})

test("a rebuilt main.css reloads the static sheet; other files are ignored", async () => {
	const state = await style_fixture()
	state.module.init_css()
	state.events.length = 0
	state.touch("/styles/style/compile/other.css")
	assert.deepEqual(state.events, [])
	state.touch(css_path)
	assert.deepEqual(state.events, [`load static ${css_path}`])
	assert.equal(state.sources.length, 0)
})

test("a build moved over main.css reloads the static sheet", async () => {
	const state = await style_fixture()
	state.module.init_css()
	state.events.length = 0
	state.touch("/styles/style/compile/.main.abc.css", css_path)
	assert.deepEqual(state.events, [`load static ${css_path}`])
	assert.equal(state.sources.length, 0)
})

test("shutdown cancels the stylesheet watch", async () => {
	const state = await style_fixture()
	state.module.init_css()
	state.events.length = 0
	state.shutdown()
	assert.deepEqual(state.events, ["cancel"])
	state.shutdown()
	assert.deepEqual(state.events, ["cancel"])
})

test("a stylesheet watch that cannot start is logged", async (t) => {
	const error = t.mock.method(console, "error", () => {})
	const monitor_error = new Error("inotify limit")
	const state = await style_fixture({ monitor_error })
	state.module.init_css()
	assert.deepEqual(
		error.mock.calls.map((call) => call.arguments),
		[["style.watch: Failed to monitor compiled CSS", monitor_error]],
	)

	state.shutdown()
	assert.equal(state.events.includes("cancel"), false)
})

test("a missing stylesheet is reported and nothing is loaded", async (t) => {
	const error = t.mock.method(console, "error", () => {})
	const state = await style_fixture({ css_exists: false })
	state.module.init_css()
	assert.deepEqual(
		error.mock.calls.map((call) => call.arguments),
		[[`style.reset: CSS file not found: ${css_path}`]],
	)
	assert.deepEqual(state.events, [
		"subscribe scale,font,theme,bar.corners,hyprland.gaps,transition.duration",
		"add unloaded 600",
		"watch /styles/style/compile 8",
	])
	assert.equal(state.events.includes("add runtime 600"), false)

	state.events.length = 0
	state.create_sheet()
	state.touch(css_path)
	assert.deepEqual(state.events, [
		`load static ${css_path}`,
		"string runtime a",
		"add runtime 600",
	])
	assert.equal(state.sources.length, 0)
})
