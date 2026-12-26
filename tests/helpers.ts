import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { load_module } from "./load_module.ts"
import { attempt } from "../lib/result.ts"

export type node = {
	type: unknown
	props: Record<string, any>
	[key: string]: any
}

export function tick() {
	return new Promise((resolve) => setImmediate(resolve))
}

export function read(value) {
	return typeof value === "function" ? value() : value
}

export function gio_uri_path(uri: string) {
	const path = attempt(() => {
		const url = new URL(uri)
		if (url.protocol !== "file:") return null
		return decodeURIComponent(url.pathname)
	})
	return path.ok ? path.value : null
}

export function make(type, props: Record<string, any> = {}) {
	if (typeof type === "function") return type(props)

	const widget = emitter({ fields: { type, props, children: [] as any[] } })
	for (const child of [props.children].flat(Infinity))
		if (child) runtime.append(widget, child)
	return widget
}

export function notification_widget(type) {
	const widget = make(type)
	widget.get_child_revealed = () => false
	widget.insert_child_after = (child, previous) => {
		const index = previous ? widget.children.indexOf(previous) + 1 : 0
		attach(widget, child, index)
	}
	widget.remove = (child) => env.removeChild(widget, child)
	return widget
}

function is_node(value): value is node {
	return Boolean(value) && typeof value === "object" && "props" in value
}

function walk(value): any[] {
	if (Array.isArray(value)) return value.flatMap(walk)
	if (value instanceof Fragment) return [...value].flatMap(walk)
	if (!is_node(value)) return []

	return [value, ...walk(value.children)]
}

export function nodes(root, type?: unknown): any[] {
	const found = walk(root)
	if (type === undefined) return found
	return found.filter((node) => node.type === type)
}

export function shell_quote(value: string) {
	return `'${value.replaceAll("'", "'\\''")}'`
}

export function available(command: string) {
	return spawnSync("which", [command], { stdio: "ignore" }).status === 0
}

export function command_path(command: string) {
	const found = spawnSync("which", [command], { encoding: "utf8" })
	assert.equal(found.status, 0, `${command} is required`)
	return found.stdout.trim()
}

export function has_gtk_test_tools() {
	return available("gjs") && available("xvfb-run")
}

export function xvfb_args(...command: string[]) {
	return ["-n", String(1000 + process.pid), "-a", ...command]
}

export function schema_data_dirs() {
	const schema_dirs = [
		"AstalNotifd-0.1.typelib",
		"Gtk-4.0.typelib",
		"GDesktopEnums-3.0.typelib",
	].map((name) => {
		const typelib_dir = process.env.GI_TYPELIB_PATH?.split(":").find((path) =>
			existsSync(join(path, name)),
		)
		assert.ok(typelib_dir, `${name} is required for the native fixture`)

		const schemas = join(typelib_dir, "../../share/gsettings-schemas")
		const dirs = readdirSync(schemas)
			.map((child) => join(schemas, child))
			.filter((path) =>
				existsSync(join(path, "glib-2.0/schemas/gschemas.compiled")),
			)
		assert.equal(
			dirs.length,
			1,
			`compiled schemas for ${name} must be available`,
		)
		return dirs[0]
	})
	return [...schema_dirs, process.env.XDG_DATA_DIRS].filter(Boolean).join(":")
}

export function measure_component(
	name: string,
	aliases: string[],
	boundary: string,
	script: string,
) {
	const root = fileURLToPath(new URL("../", import.meta.url))
	const stage = mkdtempSync(join(tmpdir(), "ags-measure-"))
	try {
		const entry = join(stage, "measure.tsx")
		const output = join(stage, "measure")
		const fixture = join(stage, "boundary.ts")
		const app = join(stage, "app.ts")
		cpSync(join(root, "widget/Bar/components", name), join(stage, name), {
			recursive: true,
		})
		writeFileSync(app, "export default { get_window: () => null }")
		writeFileSync(
			fixture,
			`import { Gtk } from "ags/gtk4"
import { jsx } from "ags/gtk4/jsx-runtime"
import { createState } from "ags"
export const PopupWindow = ({ children }) => jsx(Gtk.Window, { children })
export const Placeholder = ({ label }) => new Gtk.Label({ label })
${boundary}`,
		)
		writeFileSync(
			join(stage, "PanelButton.ts"),
			"export const PanelButton = ({ children }) => children",
		)
		writeFileSync(join(stage, "Notifications.ts"), 'export * from "./boundary"')
		writeFileSync(
			entry,
			`import { Gtk, Gdk } from "ags/gtk4"
import { createRoot } from "ags"
import GLib from "gi://GLib"
import Gsk from "gi://Gsk"
import { ${name} } from "./${name}"
import * as fixture from "./boundary"
Gtk.init()
function mount() {
    return createRoot(dispose => ({ window: ${name}.Window(), dispose }))
}
${script}`,
		)

		const modules = [
			"$shell/options",
			"widget/shared/Placeholder",
			"widget/shared/PopupWindow",
			...aliases,
		]
		const bundle = spawnSync(
			"ags",
			[
				"bundle",
				entry,
				output,
				"-g",
				"4",
				"-r",
				root,
				"--alias",
				`$lib/app=${app}`,
				...modules.flatMap((module) => ["--alias", `${module}=${fixture}`]),
			],
			{ encoding: "utf8", timeout: 60_000 },
		)
		assert.equal(bundle.status, 0, bundle.stderr || bundle.stdout)

		const run = spawnSync("xvfb-run", xvfb_args(output), {
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				XDG_RUNTIME_DIR: stage,
				GTK_A11Y: "none",
				GDK_BACKEND: "x11",
				GSETTINGS_BACKEND: "memory",
				XDG_DATA_DIRS: schema_data_dirs(),
			},
		})
		assert.equal(run.status, 0, run.stderr || run.error?.message)
		assert.doesNotMatch(run.stderr, /Gtk-(?:WARNING|CRITICAL)|Gjs-CRITICAL/)
		return JSON.parse(run.stdout)
	} finally {
		rmSync(stage, { recursive: true, force: true })
	}
}

export function load_style_metrics() {
	return load_module("style/runtime_css.ts", {
		"$lib/gtk": { parse_font: assert.fail },
		"$shell/options": { default: {} },
	})
}

export function compile_styles() {
	const styles = readdirSync(new URL("../widget/", import.meta.url), {
		recursive: true,
		encoding: "utf8",
	})
		.filter((file) => file.endsWith(".scss"))
		.sort()

	const input = [
		"@use 'style/base';",
		...styles.map((file) => `@use 'widget/${file}' as *;`),
	].join("\n")

	const run = spawnSync(
		"sass",
		["--stdin", "--load-path=.", "--no-source-map"],
		{
			input,
			encoding: "utf8",
			timeout: 10000,
		},
	)
	assert.equal(run.status, 0, run.stderr)
	return run.stdout
}

export function wait(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

export function wayland_socket(runtime: string) {
	return readdirSync(runtime).find(
		(name) =>
			/^wayland-\d+$/.test(name) && statSync(join(runtime, name)).isSocket(),
	)
}

export function noop_timer() {
	return { cancel() {} }
}

export function immediate_idle(callback) {
	return callback()
}

export function immediate_debounce(_ms, callback) {
	return { call: callback, cancel() {} }
}

export type fake_timer = {
	ms: number
	callback: () => void
	cancelled: boolean
	cancel(): void
}

export function capture_timer(timers: fake_timer[]) {
	return (ms: number, callback: () => void) => {
		const timer = {
			ms,
			callback,
			cancelled: false,
			cancel() {
				this.cancelled = true
			},
		}
		timers.push(timer)
		return timer
	}
}

export type fake_idle = Omit<fake_timer, "ms">

export function capture_idle(timers: fake_idle[]) {
	return (callback: () => void) => {
		const timer = {
			callback,
			cancelled: false,
			cancel() {
				this.cancelled = true
			},
		}
		timers.push(timer)
		return timer
	}
}

export function queued_idle(callbacks: (() => void)[]) {
	return (callback: () => void) => {
		callbacks.push(callback)
		return { cancel: () => callbacks.splice(callbacks.indexOf(callback), 1) }
	}
}

export function run_idles(timers: fake_idle[]) {
	for (const timer of timers.splice(0)) if (!timer.cancelled) timer.callback()
}

type listener = { event: string; callback: (...args: any[]) => void }

export function emitter<T extends object>({ fields = {} as T } = {}) {
	let next = 1
	const listeners = new Map<number, listener>()
	return Object.assign(fields, {
		listeners,
		connect(event: string, callback: (...args: any[]) => void) {
			const id = next++
			listeners.set(id, { event, callback })
			return id
		},
		disconnect(id: number) {
			assert.ok(listeners.delete(id))
		},
		emit(event: string, ...args: any[]) {
			const [base] = event.split("::")
			let result: unknown
			for (const id of [...listeners.keys()]) {
				const listener = listeners.get(id)
				if (listener && (listener.event === event || listener.event === base))
					result = listener.callback(this, ...args)
			}
			return result
		},
	})
}

export function poll_clock() {
	const polls = new Set<{ next: number; period: number; tick(): void }>()
	let now = 0
	return {
		active: () => polls.size,
		createPoll(
			initial: number,
			period: number,
			update: (tick: number) => number,
		) {
			assert.ok(period > 0)
			return gnim.createExternal(initial, (set) => {
				const poll = { next: now, period, tick: () => set(update) }
				polls.add(poll)
				return () => polls.delete(poll)
			})
		},
		advance(ms: number) {
			now += ms
			for (const poll of polls)
				while (poll.next <= now && polls.has(poll)) {
					poll.next += poll.period
					poll.tick()
				}
		},
	}
}

export function glib_clock() {
	const sources = new Map<number, { ms: number; callback: () => boolean }>()
	const added: string[] = []
	const removed: number[] = []
	let next = 1

	function add(kind: string, priority: number, callback, ms?: number) {
		const id = next++
		sources.set(id, { ms: ms ?? 0, callback })
		added.push(`${id}:${kind}:${priority}${ms === undefined ? "" : `:${ms}`}`)
		return id
	}
	return {
		sources,
		added,
		removed,
		tick(id: number) {
			const source = sources.get(id)
			assert.ok(source)
			const keep = source.callback()
			if (!keep) sources.delete(id)
			return keep
		},
		run(ms: number) {
			for (const [id, source] of [...sources])
				if (source.ms === ms && sources.has(id)) {
					sources.delete(id)
					source.callback()
				}
		},
		glib: {
			PRIORITY_DEFAULT: 0,
			PRIORITY_DEFAULT_IDLE: 200,
			SOURCE_REMOVE: false,
			SOURCE_CONTINUE: true,
			timeout_add: (priority, ms, callback) =>
				add("timeout", priority, callback, ms),
			idle_add: (priority, callback) => add("idle", priority, callback),
			Source: {
				remove: (id: number) => {
					removed.push(id)
					assert.ok(sources.delete(id))
				},
			},
		},
	}
}

type hyprland_stub = { message_async?: (message: string) => Promise<string> }

type timer_stub = (ms: number, callback: () => void) => { cancel(): void }

export function load_hyprland({
	hyprland = {},
	app = {},
	timeout = noop_timer,
}: {
	hyprland?: object
	app?: object
	timeout?: timer_stub
} = {}): Promise<Record<string, any>> {
	return load_module("lib/hyprland.ts", {
		"gi://AstalHyprland": { default: { get_default: () => hyprland } },
		"ags/gtk4": { Gdk: {} },
		"gi://GLib": {
			default: {
				LogLevelFlags: { LEVEL_CRITICAL: 0 },
				log_set_handler: () => 0,
				log_remove_handler: () => {},
			},
		},
		"$lib/app": { default: app },
		"$lib/time": { timeout },
	})
}

let routed: hyprland_stub = {}

let shared: Promise<Record<string, any>> | undefined

export function with_hyprland_command<T extends { hyprland: object }>(
	module: T,
) {
	return {
		...module,
		hyprland_command: async (message: string) => {
			shared ??= load_hyprland({
				hyprland: {
					message_async: (command: string) => routed.message_async!(command),
				},
			})
			const loaded = await shared
			routed = module.hyprland
			return loaded.hyprland_command(message)
		},
	}
}

export class StringObject {
	declare value: string

	constructor(value: string) {
		this.value = value
	}

	get_string() {
		return this.value
	}

	static $gtype = "GtkStringObject"
}

export function capture_log(calls: unknown[][]) {
	return (...args: unknown[]) => {
		if (!String(args[0]).includes("ExperimentalWarning")) calls.push(args)
	}
}

export async function flush_ticks({ turns = 4 } = {}) {
	for (let i = 0; i < turns; i++) await tick()
}

export function push_idle(callbacks: (() => void)[]) {
	return (callback: () => void) => callbacks.push(callback)
}

export function on_shutdown(callbacks: (() => void)[]) {
	return (signal: string, callback: () => void) => {
		assert.equal(signal, "shutdown")
		callbacks.push(callback)
	}
}

export class Variant {
	value: unknown

	constructor(_type, value) {
		this.value = value
	}
}

export function signals() {
	const handlers = new Map<number, [string, (...args: any[]) => void]>()
	let serial = 0
	return {
		handlers,
		connect(signal: string, callback: (...args: any[]) => void) {
			handlers.set(++serial, [signal, callback])
			return serial
		},
		disconnect(id: number) {
			assert.ok(handlers.delete(id))
		},
		emit(signal: string, ...args: any[]) {
			const [base] = signal.split("::")
			for (const id of [...handlers.keys()]) {
				const handler = handlers.get(id)
				if (handler && (handler[0] === signal || handler[0] === base))
					handler[1](...args)
			}
		},
		count(signal: string) {
			return [...handlers.values()].filter(([name]) => name === signal).length
		},
	}
}

const gnim_path = "node_modules/gnim/dist"
const scope = await load_module(`${gnim_path}/jsx/scope.ts`)
const util = await load_module(`${gnim_path}/util.ts`)

class SignalObject {
	static [Symbol.hasInstance](object) {
		return (
			typeof object?.connect === "function" &&
			typeof object.disconnect === "function"
		)
	}

	connect(
		this: Pick<ReturnType<typeof emitter>, "connect">,
		name: string,
		callback: (...args: any[]) => void,
	): number {
		return this.connect(name, callback)
	}

	disconnect(
		this: Pick<ReturnType<typeof emitter>, "disconnect">,
		handler: number,
	) {
		this.disconnect(handler)
	}
}

const state = await load_module(`${gnim_path}/jsx/state.ts`, {
	"gi://GObject": { default: { Object: SignalObject, TYPE_JSOBJECT: 1 } },
	"gi://Gio": { default: { Settings: class {} } },
	"gi://GLib": { default: {} },
	"../util.js": util,
	"./scope.js": scope,
})

const { Fragment } = await load_module(`${gnim_path}/jsx/Fragment.ts`, {
	"gi://GObject": {
		default: {
			Object: class {
				declare emit: (name: string, ...args: any[]) => void

				constructor() {
					Object.assign(this, emitter())
				}

				notify(name: string) {
					this.emit(`notify::${name}`)
				}
			},
			signals: Symbol(),
			properties: Symbol(),
			ParamSpec: { jsobject() {} },
			ParamFlags: { READABLE: 1 },
			registerClass: (type) => type,
		},
	},
})

class Widget extends SignalObject {}
class Stack extends Widget {}

function apply_style(value, apply: (text: string) => void) {
	if (!(value instanceof state.Accessor)) return apply(value)

	const update = () => apply(value.get())
	update()
	scope.onCleanup(value.subscribe(update))
}

function attach(parent, child, index = parent.children.length) {
	parent.children.splice(index, 0, child)
	child.parent = parent
	child.get_parent ??= () => child.parent

	const slot = runtime.getType(child)
	if (slot === "overlay") (parent.overlays ??= []).push(child)
	else if (slot) parent[slot] = child
	child.emit?.("notify::parent")
}

const env = {
	defaultCleanup() {},
	initProps(type) {
		if (type === Stack) return ["visibleChildName", "visible_child_name"]
	},
	setCss(widget, value) {
		apply_style(value, (css) => {
			widget.css = css.includes("{") && css.includes("}") ? css : `* { ${css} }`
		})
	},
	setClass(widget, value) {
		apply_style(value, (text) => {
			widget.cssClasses = text.split(/\s+/).filter(Boolean)
			widget.class = widget.cssClasses.join(" ")
		})
	},
	textNode(text) {
		if (typeof text === "object") return text
		return make("label", { label: String(text) })
	},
	appendChild: attach,
	removeChild(parent, child) {
		const index = parent.children.indexOf(child)
		assert.notEqual(index, -1)
		parent.children.splice(index, 1)
		child.parent = null

		const slot = runtime.getType(child)
		if (slot === "overlay")
			parent.overlays.splice(parent.overlays.indexOf(child), 1)
		else if (slot) parent[slot] = null
		child.emit?.("notify::parent")
	},
}

const fragment_imports = {
	"./Fragment.js": { Fragment },
	"./scope.js": scope,
	"./state.js": state,
	"./env.js": { env },
}
const lists = await load_module(`${gnim_path}/jsx/For.ts`, fragment_imports)
const branches = await load_module(`${gnim_path}/jsx/With.ts`, fragment_imports)
const runtime = await load_module(`${gnim_path}/jsx/jsx.ts`, {
	...fragment_imports,
	"gi://GObject": { default: { Object: SignalObject } },
	"../util.js": util,
})

export const gnim: Record<string, any> = {
	...scope,
	...state,
	...lists,
	...branches,
}

export function mount(render: () => any) {
	return scope.createRoot((dispose) => ({ tree: render(), dispose }))
}

export function create_jsx(
	host: (
		type: any,
		props: Record<string, any>,
		inputs: Record<string, any>,
	) => any = make,
) {
	function jsx(type, inputs: Record<string, any>, key?: string) {
		if (typeof type === "function" && !type.$gtype && type !== Fragment)
			return runtime.jsx(type, inputs, key)

		const { $, $type, $constructor, ...raw } = inputs
		for (const name of Object.keys(raw))
			if (raw[name] === undefined) delete raw[name]

		function construct(props) {
			if (type === Fragment) return new Fragment()

			const widget = $constructor ? $constructor(props) : host(type, props, raw)
			if (!(widget instanceof SignalObject)) emitter({ fields: widget })
			widget.props = raw
			widget.children ??= []
			if (props.child) runtime.append(widget, props.child)
			return widget
		}

		const ctor =
			type === "stack" || type?.$gtype === "GtkStack" ? Stack : Widget
		return runtime.jsx(ctor, { ...inputs, $constructor: construct }, key)
	}

	return { jsx, jsxs: jsx, Fragment }
}

export function gobject_stub(notify: (name: string, object: any) => unknown) {
	return {
		default: {
			Object: class {
				notify(name: string) {
					notify(name, this)
				}

				vfunc_finalize() {}
			},
		},
		getter: () => () => {},
		register: () => (value) => value,
	}
}

export const gobject_registration = {
	default: { registerClass: (type) => type },
}

export const capture_kinds = {
	screenshot: {
		app_name: "Screenshot",
		summary: "Screenshot taken",
		directory: "/home/user/Pictures/Screenshots/",
	},
	recording: {
		app_name: "Recorder",
		summary: "Recording saved",
		directory: "/home/user/Videos/Screencasting/",
	},
}

export const revealer_transitions = {
	CROSSFADE: 1,
	SLIDE_RIGHT: 2,
	SLIDE_LEFT: 3,
	SLIDE_DOWN: 5,
	SLIDE_UP: 4,
	SWING_RIGHT: 6,
	SWING_DOWN: 9,
}
