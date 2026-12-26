import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import test from "node:test"

import {
	available,
	gnim,
	load_hyprland,
	load_style_metrics,
	tick,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"
import * as lua from "../../lib/lua.ts"
import * as results from "../../lib/result.ts"

class NativeError extends Error {
	code: number

	constructor(code: number) {
		super(String(code))
		this.code = code
	}

	matches(_domain, code) {
		return code === this.code
	}
}

test("ensure operations verify existing entry types and close created streams", async () => {
	let type = 2
	let closed = 0
	let exists = true
	let close_error = false
	const file = {
		make_directory_with_parents() {
			if (exists) throw new NativeError(1)
		},
		query_info: () => ({ get_file_type: () => type }),
		get_parent: () => ({ get_path: () => "/parent" }),
		create() {
			if (exists) throw new NativeError(1)
			return {
				close() {
					closed++
					if (close_error) throw new NativeError(2)
					return true
				},
			}
		},
	}

	const module = await load_module("lib/files.ts", {
		"gi://Gio": {
			default: {
				File: { new_for_path: () => file },
				FileType: { DIRECTORY: 2, REGULAR: 3 },
				FileQueryInfoFlags: { NONE: 0 },
				FileCreateFlags: { PRIVATE: 1 },
				io_error_quark: () => 0,
				IOErrorEnum: { EXISTS: 1 },
			},
		},
		"gi://GLib": { default: { Error: NativeError } },
	})
	assert.equal(module.ensure_directory("/parent").ok, true)

	type = 3
	assert.equal(module.ensure_directory("/parent").ok, false)

	type = 2
	exists = false
	assert.equal(module.ensure_file("/parent/file").ok, true)
	assert.equal(closed, 1)

	close_error = true
	assert.equal(module.ensure_file("/parent/file").ok, false)
	assert.equal(closed, 2)
})

test("icon substitutions never return inherited object members", async () => {
	const module = await load_module("lib/icons.ts", {})
	for (const name of ["constructor", "toString", "__proto__"])
		assert.equal(module.substitute_icon_name(name), name)
	assert.equal(module.substitute_icon_name(""), "image-missing-symbolic")
})

function command_fixture({
	spawn_error = null as Error | null,
	finish_error = null as Error | null,
	start_error = null as Error | null,
	successful = true,
	stdout = "  out \n",
	stderr = "",
} = {}) {
	const state = {
		forced: false,
		removed: [] as number[],
		deadlines: [] as {
			priority: number
			ms: number
			fire: () => unknown
		}[],
		finish: () => {},
	}

	const process = {
		force_exit() {
			state.forced = true
		},
		communicate_utf8_async(_input, _cancellable, callback) {
			if (start_error) throw start_error
			state.finish = () => callback(this, {})
		},
		communicate_utf8_finish() {
			if (finish_error) throw finish_error
			return [true, stdout, stderr]
		},
		get_successful: () => successful,
	}

	const imports = {
		"gi://Gio": {
			default: {
				Subprocess: {
					new: () => {
						if (spawn_error) throw spawn_error
						return process
					},
				},
				SubprocessFlags: { STDOUT_PIPE: 1, STDERR_PIPE: 2 },
			},
		},
		"gi://GLib": {
			default: {
				find_program_in_path: (name) => name,
				PRIORITY_DEFAULT: 0,
				SOURCE_REMOVE: false,
				timeout_add: (priority, ms, callback) => {
					state.deadlines.push({ priority, ms, fire: callback })
					return 42
				},
				Source: { remove: (id: number) => state.removed.push(id) },
			},
		},
	}
	return { state, imports }
}

test("run command returns trimmed output and clears its deadline", async () => {
	const { state, imports } = command_fixture()
	const module = await load_module("lib/subprocess.ts", imports)
	const pending = module.run_command(["tool", "arg"], { timeout_ms: 300 })
	await Promise.resolve()
	assert.equal(state.deadlines[0].priority, 0)
	assert.equal(state.deadlines[0].ms, 300)

	state.finish()
	assert.deepEqual(await pending, { ok: true, value: "out" })
	assert.deepEqual(state.removed, [42])
})

test("run command reports spawn and exchange failures", async () => {
	const spawn_error = new Error("no such program")
	const spawned = command_fixture({ spawn_error })
	const spawn_module = await load_module("lib/subprocess.ts", spawned.imports)
	assert.deepEqual(await spawn_module.run_command(["tool"]), {
		ok: false,
		err: spawn_error,
	})
	assert.equal(spawned.state.deadlines.length, 0)

	const finish_error = new Error("pipe broke")
	const broken = command_fixture({ finish_error })
	const broken_module = await load_module("lib/subprocess.ts", broken.imports)
	const pending = broken_module.run_command(["tool"])
	await Promise.resolve()
	broken.state.finish()
	assert.deepEqual(await pending, { ok: false, err: finish_error })
	assert.deepEqual(broken.state.removed, [42])
})

test("run command reports an exchange that cannot start and clears its deadline", async () => {
	const start_error = new Error("bad arguments")
	const { state, imports } = command_fixture({ start_error })
	const module = await load_module("lib/subprocess.ts", imports)
	assert.deepEqual(await module.run_command(["tool"]), {
		ok: false,
		err: start_error,
	})
	assert.deepEqual(state.removed, [42])
	assert.equal(state.forced, true)
})

test("run command reports a failed exit with stderr or the program name", async () => {
	for (const [stderr, message] of [
		["  bad input \n", "bad input"],
		["  ", "tool failed"],
	]) {
		const { state, imports } = command_fixture({ successful: false, stderr })
		const module = await load_module("lib/subprocess.ts", imports)
		const pending = module.run_command(["tool"])
		await Promise.resolve()
		state.finish()
		const ran = await pending
		assert.equal(ran.ok, false)
		assert.equal(ran.err.message, message)
	}
})

test("run command deadline kills the process and reports the timeout", async () => {
	const { state, imports } = command_fixture()
	const module = await load_module("lib/subprocess.ts", imports)
	const pending = module.run_command(["tool"])
	await Promise.resolve()
	assert.equal(state.deadlines[0].fire(), false)
	assert.equal(state.forced, true)

	state.finish()
	const ran = await pending
	assert.equal(ran.ok, false)
	assert.equal(ran.err.message, "Timed out running tool")
	assert.deepEqual(state.removed, [])
})

test("program availability follows the executable path lookup", async () => {
	const { imports } = command_fixture()
	imports["gi://GLib"].default.find_program_in_path = (name) =>
		name === "present" ? "/bin/present" : null
	const module = await load_module("lib/subprocess.ts", imports)
	assert.equal(module.has_program("present"), true)
	assert.equal(module.has_program("missing"), false)
})

test(
	"native reconnect restores membership, focus and moves and never applies an older client reply",
	{ skip: !available("gjs") },
	async () => {
		const runtime = mkdtempSync(join(tmpdir(), "ags-reconnect-"))
		const directory = join(runtime, "hypr", "test")
		mkdirSync(directory, { recursive: true })

		let connections = 0
		let snapshots = 0
		const client_reads: number[] = []
		let fullscreen = 0
		const titles = { "0xaa": "window", "0xbb": "window", "0xcc": "window" }
		let event_socket: Socket
		let resume: () => void
		let finish_stale: () => void

		const events = createServer((socket) => {
			event_socket = socket
			connections++
			if (connections === 1) socket.end()
			if (connections === 3) finish_stale()
		})

		const commands = createServer((socket) =>
			socket.once("data", (bytes) => {
				const fresh = connections > 1
				const command = bytes.toString()
				if (fresh && command === "j/monitors") {
					snapshots++
					if (snapshots === 1) return socket.end()
				}
				if (command === "j/clients") client_reads.push(snapshots)

				const id = fresh ? 2 : 1
				const client = (address: keyof typeof titles, workspace: number) => ({
					address,
					workspace: { id: workspace },
					monitor: id,
					mapped: true,
					hidden: false,
					floating: false,
					class: "app",
					title: titles[address],
					initialTitle: "",
					initialClass: "",
					pid: 1,
					xwayland: false,
					pinned: false,
					swallowing: "",
					focusHistoryID: 0,
					at: [0, 0],
					size: [10, 10],
					fullscreen,
					fullscreenClient: 0,
				})

				const replies = {
					"j/monitors": [
						{
							id,
							name: `DP-${id}`,
							description: "",
							make: "",
							model: "",
							serial: "",
							width: 800,
							height: 600,
							refreshRate: 60,
							x: 0,
							y: 0,
							scale: 1,
							transform: 0,
							focused: true,
							dpmsStatus: true,
							vrr: false,
							activelyTearing: false,
							disabled: false,
							currentFormat: "",
							reserved: [0, 0, 0, 0],
							availableModes: [],
							activeWorkspace: { id },
							specialWorkspace: { id: 0 },
						},
					],
					"j/workspaces": [id, 3].map((key) => ({
						id: key,
						name: String(key),
						monitorID: id,
						hasfullscreen: false,
						lastwindow: "",
					})),
					"j/clients": [
						client("0xaa", snapshots === 6 ? 3 : id),
						client(fresh ? "0xcc" : "0xbb", 3),
					],
					"j/activewindow": fresh ? {} : { address: "0xbb" },
					"j/activeworkspace": { id },
				}

				const secondary = { ...replies["j/monitors"][0], focused: false }
				replies["j/monitors"].push(
					{ ...secondary, id: 4, name: fresh ? "HDMI-A-1" : "DP-4" },
					{ ...secondary, id: 5, name: "DP-5" },
				)

				const reply = () => socket.end(JSON.stringify(replies[command]))
				if (snapshots === 2 && command === "j/monitors") {
					resume = reply
					event_socket.write("activewindowv2>>aa\n")
					return
				}

				if (command === "j/clients") {
					const nth = client_reads.filter((read) => read === snapshots).length
					if (snapshots === 3) {
						finish_stale = reply
						fullscreen = 2
						event_socket.end()
						return
					}
					if (snapshots === 4 && nth === 1) {
						resume = reply
						titles["0xaa"] = "updated"
						event_socket.write("windowtitlev2>>aa,updated\n")
						return
					}
					if (snapshots === 5 && nth === 2) {
						resume = reply
						fullscreen = 0
						event_socket.write("fullscreen>>0\n")
						return
					}
				}
				reply()
			}),
		)

		try {
			await Promise.all([
				once(events.listen(join(directory, ".socket2.sock")), "listening"),
				once(commands.listen(join(directory, ".socket.sock")), "listening"),
			])

			const child = spawn(
				"gjs",
				[
					"-c",
					`
const { AstalHyprland, GLib } = imports.gi
const h = AstalHyprland.get_default()
const retained = h.get_client("aa")
const workspace = h.get_workspace(3)
const removed = h.get_workspace(1)
const original = h.get_monitor(4)
const stable = h.get_monitor(5)
const outputs = {added:[],removed:[]}
const membership = [removed.get_clients().length]
removed.connect("removed", () => membership.push(removed.get_clients().length))
h.connect("monitor-added", (_, monitor) => outputs.added.push(monitor.id))
h.connect("monitor-removed", (_, id) => outputs.removed.push(id))
const loop = new GLib.MainLoop(null,false)
const signals = []
const titles = [retained.title]
const placements = []
let source
retained.connect("notify::title", () => {
    if (titles[titles.length - 1] !== retained.title) titles.push(retained.title)
})
for (const name of ["client-added", "client-removed", "client-moved", "monitor-added", "monitor-removed", "workspace-added", "workspace-removed", "notify::clients", "notify::workspaces", "notify::monitors"])
    h.connect(name, () => signals.push(name))
h.connect("event", (_, name, args) => {
    signals.push([name, args, retained.fullscreen, retained.workspace?.id ?? null, retained.title])
    if (name === "resync") {
        source ??= h.get_workspace(2)
        placements.push([source === h.get_workspace(2), workspace === h.get_workspace(3),
            source.get_clients().map(c => c.address), workspace.get_clients().map(c => c.address).sort(), h.get_client("cc").title])
        if (placements.length === 2) loop.quit()
    }
    print(name === "windowtitlev2" ? args : name)
})
loop.run()
print(JSON.stringify([retained === h.get_client("aa"), h.get_client("bb"), placements, h.focused_monitor.id, h.focused_workspace.id, h.focused_client,
    membership, original !== h.get_monitor(4), original.name, h.get_monitor(4).name, stable === h.get_monitor(5), outputs.added.sort(), outputs.removed.sort(), titles, signals]))
`,
				],
				{
					env: {
						...process.env,
						XDG_RUNTIME_DIR: runtime,
						HYPRLAND_INSTANCE_SIGNATURE: "test",
					},
					timeout: 10000,
				},
			)

			let output = ""
			let errors = ""
			createInterface({ input: child.stdout }).on("line", (line) => {
				if (line.startsWith("[")) output = line
				if (line === "activewindowv2" || line === "aa,updated") resume()
				if (line === "resync" && snapshots === 5) {
					titles["0xaa"] = "late"
					event_socket.write("windowtitlev2>>aa,late\n")
				}
				if (line === "fullscreen") resume()
				if (line === "aa,late") event_socket.end()
			})
			child.stderr.on("data", (chunk) => (errors += chunk))
			const [code] = await once(child, "close")

			assert.equal(code, 0, errors)
			assert.equal(connections, 4)
			assert.equal(snapshots, 6)
			assert.deepEqual(client_reads, [0, 2, 3, 4, 4, 5, 5, 5, 6])
			assert.match(errors, /Could not refresh Hyprland/)
			assert.doesNotMatch(errors, /CRITICAL/)
			assert.deepEqual(JSON.parse(output), [
				true,
				null,
				[
					[true, true, ["aa"], ["cc"], "window"],
					[true, true, [], ["aa", "cc"], "window"],
				],
				2,
				2,
				null,
				[1, 0],
				true,
				"DP-4",
				"HDMI-A-1",
				true,
				[2, 4],
				[1, 4],
				["window", "updated", "late"],
				[
					["activewindowv2", "aa", 0, 1, "window"],
					["windowtitlev2", "aa,updated", 2, null, "updated"],
					"client-removed",
					"workspace-removed",
					"monitor-removed",
					"monitor-removed",
					"monitor-added",
					"monitor-added",
					"workspace-added",
					"client-added",
					"client-moved",
					"notify::monitors",
					"notify::workspaces",
					"notify::clients",
					["resync", "", 2, 2, "updated"],
					["fullscreen", "0", 0, 2, "late"],
					["windowtitlev2", "aa,late", 0, 2, "late"],
					"client-moved",
					["resync", "", 0, 3, "late"],
				],
			])
		} finally {
			events.close()
			commands.close()
			rmSync(runtime, { recursive: true, force: true })
		}
	},
)

test("monitor changes supersede outstanding queries and disposal ignores replies", async () => {
	let changed: () => void
	const pending: ((text: string) => void)[] = []
	const module = await load_hyprland({
		hyprland: {
			message_async: () => new Promise((resolve) => pending.push(resolve)),
			connect: () => 1,
			disconnect() {},
		},
		app: {
			connect(_key, fn) {
				changed = fn
				return 1
			},
			disconnect() {},
		},
	})

	const synced: string[][] = []
	const stop = module.watch_live_monitors((names) => synced.push([...names]))
	changed!()
	changed!()
	assert.equal(pending.length, 1)

	pending.shift()!("[]")
	await tick()
	assert.equal(pending.length, 1)

	stop()
	pending.shift()!("[]")
	await tick()
	assert.deepEqual(synced, [])
})

test("live monitor sync retries unexpected replies and reports monitors", async () => {
	let reply = "{}"
	let failures = 0
	const monitors = ["eDP-1", "HDMI-A-1"].map((connector) => ({
		get_connector: () => connector,
	}))
	const synced: object[][] = []
	const retries: (() => void)[] = []
	const module = await load_hyprland({
		hyprland: {
			message_async: async () => reply,
			connect: () => 1,
			disconnect() {},
		},
		app: { get_monitors: () => monitors, connect: () => 1, disconnect() {} },
		timeout: (_ms, callback) => {
			retries.push(callback)
			return { cancel() {} }
		},
	})

	module.watch_live_monitors(
		(current) => synced.push([...current]),
		() => failures++,
	)
	await tick()
	assert.equal(failures, 1)
	assert.equal(synced.length, 0)
	assert.equal(retries.length, 1)

	reply = "not json"
	retries[0]()
	await tick()
	assert.equal(synced.length, 0)
	assert.equal(retries.length, 2)

	reply = "[null]"
	retries[1]()
	await tick()
	assert.equal(failures, 3)
	assert.equal(synced.length, 0)
	assert.equal(retries.length, 3)

	reply = JSON.stringify([{ name: "eDP-1" }, { id: 3 }, { name: "HDMI-A-1" }])
	retries[2]()
	await tick()
	assert.equal(failures, 3)
	assert.deepEqual(synced, [monitors])
	assert.equal(retries.length, 3)
})

test("live monitor sync reports why the query kept failing", async (t) => {
	let reply = "[]"
	const retries: (() => void)[] = []
	const logged: unknown[][] = []
	t.mock.method(console, "error", (...args) => logged.push(args))
	const module = await load_hyprland({
		hyprland: {
			message_async: async () => reply,
			connect: () => 1,
			disconnect() {},
		},
		app: { connect: () => 1, disconnect() {}, get_monitors: () => [] },
		timeout: (_ms, callback) => {
			retries.push(callback)
			return { cancel() {} }
		},
	})

	module.watch_live_monitors(() => {})
	for (const [failing, expected] of [
		["{}", /Unexpected monitor reply/],
		["not json", /JSON/],
	] as const) {
		reply = failing
		logged.length = 0
		const first = retries.length
		module.watch_live_monitors(() => {})
		await tick()
		while (retries.length > first && logged.length === 0) {
			retries[retries.length - 1]()
			await tick()
		}
		assert.equal(logged.length, 1)
		assert.equal(logged[0][0], "hyprland.monitors: Failed to query monitors")
		assert.match(String(logged[0][1]), expected)
	}
})

test("Hyprland command accepts only all-ok replies and returns IPC failures", async () => {
	let reply: Promise<string> = Promise.resolve("ok")
	const module = await load_hyprland({
		hyprland: { message_async: () => reply },
	})
	assert.deepEqual(await module.hyprland_command("dispatch x"), {
		ok: true,
		value: undefined,
	})

	reply = Promise.resolve("ok\n\nok\n")
	assert.equal((await module.hyprland_command("dispatch x")).ok, true)

	for (const text of ["", "ok\nInvalid dispatcher"]) {
		reply = Promise.resolve(text)
		const rejected = await module.hyprland_command("dispatch x")
		assert.equal(rejected.ok, false)
		assert.equal(rejected.err.message, `Hyprland rejected dispatch x: ${text}`)
	}

	const socket_error = new Error("EAGAIN")
	reply = Promise.reject(socket_error)
	assert.deepEqual(await module.hyprland_command("dispatch x"), {
		ok: false,
		err: socket_error,
	})
})

test("Hyprland query parses JSON and returns parse and socket failures", async () => {
	let reply: Promise<string> = Promise.resolve('{"keyboards":[]}')
	const requests: string[] = []
	const module = await load_hyprland({
		hyprland: {
			message_async: (request: string) => {
				requests.push(request)
				return reply
			},
		},
	})
	const devices = await module.hyprland_query("devices")
	assert.equal(devices.ok, true)
	assert.equal(JSON.stringify(devices.value.data), '{"keyboards":[]}')
	assert.equal(devices.value.raw, '{"keyboards":[]}')
	assert.deepEqual(requests, ["j/devices"])

	reply = Promise.resolve("not json")
	const invalid = await module.hyprland_query("monitors all")
	assert.equal(invalid.ok, false)
	assert.equal(invalid.err.name, "SyntaxError")
	assert.deepEqual(requests, ["j/devices", "j/monitors all"])

	const socket_error = new Error("EAGAIN")
	reply = Promise.reject(socket_error)
	assert.deepEqual(await module.hyprland_query("monitors"), {
		ok: false,
		err: socket_error,
	})
})

test("lua strings escape quotes, backslashes and control bytes", async () => {
	assert.equal(lua.lua_string('say "hi" \\ now'), '"say \\"hi\\" \\\\ now"')
	assert.equal(lua.lua_string("a\nb\x00\x7f"), '"a\\010b\\000\\127"')
	assert.equal(lua.lua_string(""), '""')
})

test("wallpaper palettes keep their exact colors for neutral and tinted samples", async () => {
	const { build_wallpaper_palette } = await import("../../lib/colors.ts")
	const gray = (value: number) => ({ r: value, g: value, b: value })
	const neutral = {
		dark: {
			bg: "#0b0b0b",
			fg: "#e8e8e8",
			widget: "#e8e8e8",
			border: "#7a7a7a",
			primary_bg: "#d7d7d7",
			primary_fg: "#000000",
			error_bg: "#ef6661",
		},
		light: {
			bg: "#f8f8f8",
			fg: "#161616",
			widget: "#161616",
			border: "#5d5d5d",
			primary_bg: "#292929",
			primary_fg: "#ffffff",
			error_bg: "#ba3535",
		},
	}
	assert.equal(build_wallpaper_palette([]), null)
	assert.deepEqual(
		build_wallpaper_palette([gray(0.2), gray(0.5), gray(0.8)]),
		neutral,
	)
	assert.deepEqual(
		build_wallpaper_palette([
			{ r: 0.9, g: 0.1, b: 0.1 },
			...Array.from({ length: 300 }, () => gray(0.4)),
		]),
		neutral,
	)
	assert.deepEqual(
		build_wallpaper_palette([
			{ r: 0.7, g: 0.75, b: 0.8 },
			{ r: 0.72, g: 0.74, b: 0.82 },
		]),
		neutral,
	)
	assert.deepEqual(build_wallpaper_palette([{ r: 0.1, g: 0.8, b: 0.2 }]), {
		dark: {
			bg: "#070d07",
			fg: "#e2ebe2",
			widget: "#e2ebe2",
			border: "#6e806d",
			primary_bg: "#5ec660",
			primary_fg: "#080d08",
			error_bg: "#ef6661",
		},
		light: {
			bg: "#f2fcf1",
			fg: "#121812",
			widget: "#121812",
			border: "#526351",
			primary_bg: "#289630",
			primary_fg: "#080d08",
			error_bg: "#ba3535",
		},
	})
	assert.deepEqual(
		build_wallpaper_palette([
			{ r: 0.9, g: 0.1, b: 0.1 },
			{ r: 0.8, g: 0.2, b: 0.15 },
			{ r: 0.1, g: 0.2, b: 0.9 },
			gray(0.3),
			{ r: 0.95, g: 0.6, b: 0.1 },
		]),
		{
			dark: {
				bg: "#120807",
				fg: "#f2e4e2",
				widget: "#f2e4e2",
				border: "#8e736f",
				primary_bg: "#fe8070",
				primary_fg: "#100908",
				error_bg: "#ef6661",
			},
			light: {
				bg: "#fff6f5",
				fg: "#1c1412",
				widget: "#1c1412",
				border: "#705652",
				primary_bg: "#cf4a3e",
				primary_fg: "#000000",
				error_bg: "#ba3535",
			},
		},
	)
	assert.deepEqual(
		build_wallpaper_palette([
			{ r: 0, g: 0, b: 0 },
			{ r: 1, g: 1, b: 1 },
			{ r: 0.02, g: 0, b: 0.3 },
		]),
		{
			dark: {
				bg: "#080b13",
				fg: "#e3e8f2",
				widget: "#e3e8f2",
				border: "#717a90",
				primary_bg: "#88a7fd",
				primary_fg: "#090b10",
				error_bg: "#ef6661",
			},
			light: {
				bg: "#f6f8ff",
				fg: "#13161d",
				widget: "#13161d",
				border: "#555d72",
				primary_bg: "#5776d8",
				primary_fg: "#090b10",
				error_bg: "#ba3535",
			},
		},
	)
	assert.deepEqual(
		build_wallpaper_palette([
			{ r: 1, g: 1, b: 0 },
			{ r: 0.9, g: 0.9, b: 0.1 },
		]),
		{
			dark: {
				bg: "#0c0c04",
				fg: "#e8e9de",
				widget: "#e8e9de",
				border: "#7b7c65",
				primary_bg: "#b2b218",
				primary_fg: "#0b0c06",
				error_bg: "#ef6661",
			},
			light: {
				bg: "#f9faec",
				fg: "#16170f",
				widget: "#16170f",
				border: "#5f6049",
				primary_bg: "#828316",
				primary_fg: "#0b0c06",
				error_bg: "#ba3535",
			},
		},
	)
})

test("brightness icons step through their thresholds", async () => {
	const icons = await import("../../lib/icons.ts")
	const screen = [0, 0.1, 0.25, 0.5, 0.75, 1].map((level) =>
		icons.brightness_icon(level),
	)
	assert.deepEqual(screen, [
		"display-brightness-off-symbolic",
		"display-brightness-low-symbolic",
		"display-brightness-medium-symbolic",
		"display-brightness-high-symbolic",
		"display-brightness-symbolic",
		"display-brightness-symbolic",
	])

	const keyboard = [0, 0.3, 0.4, 0.8].map((level) =>
		icons.brightness_icon(level, "keyboard"),
	)
	assert.deepEqual(keyboard, [
		"keyboard-brightness-off-symbolic",
		"keyboard-brightness-low-symbolic",
		"keyboard-brightness-medium-symbolic",
		"keyboard-brightness-high-symbolic",
	])
	assert.equal(
		icons.substitute_icon_name("Playback"),
		"sound-wave-alt-symbolic",
	)
	assert.equal(icons.substitute_icon_name("", "fallback"), "fallback")
	assert.equal(icons.substitute_icon_name("custom"), "custom")
})

function signature_file(fail: Error | null, path: string, etag: string | null) {
	return {
		query_info: (attributes: string, flags: number) => {
			if (fail) throw fail
			assert.equal(flags, 0)
			assert.deepEqual(
				new Set(attributes.split(",")),
				new Set([
					"standard::type",
					"standard::size",
					"time::modified",
					"time::modified-usec",
					"etag::value",
				]),
			)
			return {
				get_file_type: () => (path === "/pipe" ? 4 : 3),
				get_size: () => (path === "/empty" ? 0 : 12),
				get_attribute_uint64: () => 34,
				get_attribute_uint32: () => 56,
				get_attribute_string: (name: string) => {
					assert.equal(name, "etag::value")
					return etag
				},
			}
		},
	}
}

test("file signatures join size, mtime and etag and treat a missing file as absent", async () => {
	let failure: Error | null = null
	let etag: string | null = null
	const module = await load_module("lib/files.ts", {
		"gi://Gio": {
			default: {
				File: {
					new_for_path: (path) => signature_file(failure, path, etag),
					new_for_uri: (uri: string) => ({
						get_path: () => {
							if (uri === "broken") throw new Error("Invalid URI")
							return uri === "remote" ? null : "/local"
						},
					}),
				},
				FileType: { REGULAR: 3 },
				FileQueryInfoFlags: { NONE: 0, NOFOLLOW_SYMLINKS: 1 },
				io_error_quark: () => 0,
				IOErrorEnum: { EXISTS: 1, NOT_FOUND: 2 },
			},
		},
		"gi://GLib": {
			default: {
				Error: NativeError,
				FileTest: { EXISTS: 1 },
				file_test: (path: string) => path === "/present",
			},
		},
	})
	assert.deepEqual(module.query_file_signature("/x"), {
		ok: true,
		value: { value: "12:34:56:", size: 12 },
	})
	etag = "first"
	assert.deepEqual(module.query_file_signature("/x"), {
		ok: true,
		value: { value: "12:34:56:first", size: 12 },
	})
	etag = "second"
	assert.deepEqual(module.query_file_signature("/x"), {
		ok: true,
		value: { value: "12:34:56:second", size: 12 },
	})
	assert.deepEqual(module.query_file_signature("/pipe"), {
		ok: true,
		value: null,
	})
	assert.equal(module.query_file_signature("/empty").value.size, 0)

	failure = new NativeError(2)
	assert.deepEqual(module.query_file_signature("/x"), { ok: true, value: null })

	failure = new NativeError(1)
	assert.deepEqual(module.query_file_signature("/x"), {
		ok: false,
		err: failure,
	})

	failure = new Error("plain")
	assert.deepEqual(module.query_file_signature("/x"), {
		ok: false,
		err: failure,
	})
	assert.equal(module.is_exists_error(new NativeError(1)), true)
	assert.equal(module.is_io_error(new NativeError(1), 1), true)
	assert.equal(module.is_io_error(new NativeError(1), 2), false)
	assert.equal(module.is_io_error(new Error("plain"), 1), false)
	assert.deepEqual(module.local_file_uri_path("file:///local"), {
		ok: true,
		value: "/local",
	})
	assert.deepEqual(module.local_file_uri_path("remote"), {
		ok: true,
		value: null,
	})
	const invalid_uri = module.local_file_uri_path("broken")
	assert.equal(invalid_uri.ok, false)
	assert.equal(invalid_uri.err.message, "Invalid URI")
	assert.equal(module.is_exists_error(new NativeError(2)), false)
	assert.equal(module.is_exists_error(new Error("1")), false)
	assert.equal(module.file_exists("/present"), true)
	assert.equal(module.file_exists("/absent"), false)
	assert.equal(module.valid_image_dimensions(8192, 4882), true)
	assert.equal(module.valid_image_dimensions(8192, 4883), false)
	assert.equal(module.valid_image_dimensions(8193, 1), false)
	assert.equal(module.valid_image_dimensions(0, 1), false)
	assert.equal(module.valid_image([{}, 8192, 4882]), true)
	assert.equal(module.valid_image([null, 8192, 4882]), false)
	assert.equal(module.valid_image([{}, 8192, 4883]), false)
})

test("file watch filters both renamed paths and preserves the requested flags", async () => {
	let changed: (
		monitor: unknown,
		file: unknown,
		other: unknown,
	) => void = () => {}
	const seen: string[] = []
	const monitor = {
		connect(signal: string, callback) {
			assert.equal(signal, "changed")
			changed = callback
		},
	}
	const watched = await load_module("lib/files.ts", {
		"gi://Gio": {
			default: {
				File: {
					new_for_path: (path: string) => ({
						monitor_directory(flags: number, cancellable: unknown) {
							seen.push(`${path}:${flags}`)
							assert.equal(cancellable, null)
							return monitor
						},
					}),
				},
			},
		},
		"gi://GLib": { default: { path_get_dirname: () => "/parent" } },
	})
	assert.equal(
		watched.watch_file("/parent/target", 8, () => seen.push("changed")).value,
		monitor,
	)
	const file = (path: string) => ({ get_path: () => path })
	changed(monitor, file("/parent/other"), null)
	changed(monitor, file("/parent/target"), null)
	changed(monitor, file("/parent/other"), file("/parent/target"))
	assert.deepEqual(seen, ["/parent:8", "changed", "changed"])
})

test("ensure file reports each failure with its reason", async () => {
	let create_error: Error | null = null
	let close_result: boolean = true
	let type = 3
	let parent: string | null = "/parent"
	let mkdir_error: Error | null = null
	const file = {
		make_directory_with_parents() {
			if (mkdir_error) throw mkdir_error
		},
		query_info: () => ({ get_file_type: () => type }),
		get_parent: () => (parent ? { get_path: () => parent } : null),
		create() {
			if (create_error) throw create_error
			return { close: () => close_result }
		},
	}

	const module = await load_module("lib/files.ts", {
		"gi://Gio": {
			default: {
				File: { new_for_path: () => file },
				FileType: { DIRECTORY: 2, REGULAR: 3 },
				FileQueryInfoFlags: { NONE: 0 },
				FileCreateFlags: { PRIVATE: 1 },
				io_error_quark: () => 0,
				IOErrorEnum: { EXISTS: 1 },
			},
		},
		"gi://GLib": { default: { Error: NativeError } },
	})

	close_result = false
	const unclosed = module.ensure_file("/parent/file")
	assert.equal(
		unclosed.err.message,
		"Could not close created file: /parent/file",
	)

	close_result = true
	create_error = new NativeError(1)
	assert.deepEqual(module.ensure_file("/parent/file"), {
		ok: true,
		value: undefined,
	})
	assert.deepEqual(module.ensure_file("/parent/file", { exclusive: true }), {
		ok: false,
		err: create_error,
	})

	type = 2
	assert.equal(
		module.ensure_file("/parent/file").err.message,
		"Not a regular file: /parent/file",
	)

	create_error = new Error("denied")
	assert.deepEqual(module.ensure_file("/parent/file"), {
		ok: false,
		err: create_error,
	})

	parent = null
	mkdir_error = new Error("never called")
	create_error = null
	assert.equal(module.ensure_file("file").ok, true)

	parent = "/parent"
	assert.deepEqual(module.ensure_file("/parent/file"), {
		ok: false,
		err: mkdir_error,
	})

	mkdir_error = new NativeError(1)
	type = 3
	assert.equal(
		module.ensure_directory("/parent").err.message,
		"Not a directory: /parent",
	)
})

test("set class follows the requested state", async () => {
	const module = await load_module("lib/gtk.ts", {
		ags: {},
		"ags/gtk4": { Gtk: { DialogError: { DISMISSED: 2 } } },
		"gi://Pango": {
			default: {
				SCALE: 1024,
				FontDescription: {
					from_string: (font: string) => ({
						get_family: () => (font === "Sans 13" ? "Sans" : null),
						get_size: () => (font === "Sans 13" ? 13 * 1024 : 0),
					}),
				},
			},
		},
	})

	const classes = new Set<string>()
	const widget = {
		has_css_class: (name: string) => classes.has(name),
		add_css_class: (name: string) => classes.add(name),
		remove_css_class: (name: string) => classes.delete(name),
	}
	module.set_class(widget, "active", false)
	assert.equal(classes.has("active"), false)

	module.set_class(widget, "active", true)
	module.set_class(widget, "active", true)
	assert.equal(classes.has("active"), true)
	module.set_class(widget, "active", false)
	assert.equal(classes.has("active"), false)
	assert.equal(module.is_dialog_dismissed({ code: 2 }), true)
	assert.equal(module.is_dialog_dismissed({ code: 1 }), false)
	assert.equal(module.is_dialog_dismissed(null), false)
	assert.deepEqual(
		{ ...module.parse_font("Sans 13") },
		{ family: "Sans", size: 13 },
	)
	assert.deepEqual(
		{ ...module.parse_font("Sans") },
		{ family: "Sans", size: 11 },
	)

	const [read] = gnim.createState(5)
	assert.equal(module.read_value(read), 5)
	assert.equal(module.read_value(7), 7)
})

test("three hundred seeded wallpaper samples keep their exact palettes", async () => {
	const { build_wallpaper_palette } = await import("../../lib/colors.ts")
	let seed = 1
	const random = () => {
		seed = (seed * 48271) % 2147483647
		return seed / 2147483647
	}
	const palettes = Array.from({ length: 300 }, () =>
		build_wallpaper_palette(
			Array.from({ length: 1 + Math.floor(random() * 16) }, () => ({
				r: random(),
				g: random() ** 3,
				b: random(),
			})),
		),
	)
	assert.equal(
		createHash("sha256").update(JSON.stringify(palettes)).digest("hex"),
		"29520e51c081738f8ed97cf0346fc66af41164c0a6a23aa4c93bbe0c2f3393ee",
	)
})

test("live monitor watcher keeps connectorless and live outputs only", async () => {
	const monitor = (connector: string | null) => ({
		get_connector: () => connector,
	})
	const monitors = [monitor("eDP-1"), monitor("HDMI-A-1"), monitor(null)]
	const module = await load_hyprland({
		hyprland: {
			message_async: async () => '[{"name":"HDMI-A-1"}]',
			connect: () => 1,
			disconnect() {},
		},
		app: { get_monitors: () => monitors, connect: () => 1, disconnect() {} },
	})
	let live: unknown[] = []
	module.watch_live_monitors((current) => (live = current))
	await tick()
	assert.deepEqual(live, [monitors[1], monitors[2]])
})

test("err builds errors from messages and preserves causes and non-string reasons", () => {
	const plain = results.err("unavailable")
	assert.equal(plain.ok, false)
	assert.ok(plain.err instanceof Error)
	assert.equal(plain.err.message, "unavailable")
	assert.equal(plain.err.cause, undefined)

	const cause = { code: 7 }
	const wrapped = results.err("failed", cause)
	assert.equal(wrapped.ok, false)
	assert.ok(wrapped.err instanceof Error)
	assert.equal(wrapped.err.message, "failed")
	assert.equal(wrapped.err.cause, cause)

	const forwarded = results.err(cause)
	assert.equal(forwarded.ok, false)
	assert.equal(forwarded.err, cause)
})

test("guards return a result-returning step as is and turn a throw into an error result", async () => {
	const failure = new Error("boom")
	assert.deepEqual(
		results.guard(() => results.ok(1)),
		{ ok: true, value: 1 },
	)
	assert.deepEqual(
		results.guard(() => results.err(failure)),
		{ ok: false, err: failure },
	)
	assert.deepEqual(
		results.guard(() => {
			throw failure
		}),
		{ ok: false, err: failure },
	)
	assert.deepEqual(await results.guard_async(async () => results.ok(2)), {
		ok: true,
		value: 2,
	})
	assert.deepEqual(
		await results.guard_async(async () => {
			throw failure
		}),
		{ ok: false, err: failure },
	)
})

test("numeric and color primitives keep clamping and rounding behavior", async () => {
	const { clamp_unit } = await import("../../lib/clamp_unit.ts")
	const { screen_corner_radius, default_icon_size } = await load_style_metrics()
	const { hex_byte, hex_color_pattern } = await import("../../lib/colors.ts")

	assert.deepEqual([-1, 0.4, 2].map(clamp_unit), [0, 0.4, 1])
	assert.equal(Number.isNaN(clamp_unit(Number.NaN)), true)
	assert.equal(screen_corner_radius(12, 3, 50), 18)
	assert.equal(default_icon_size(1.5), 24)
	assert.equal(hex_byte(15), "0f")
	assert.equal(hex_color_pattern.test("#aBc123"), true)
	assert.equal(hex_color_pattern.test("#abc"), false)
})

test("confirmed preserves failures and rejects false or missing confirmations", () => {
	const failure = new Error("permission denied")
	assert.deepEqual(results.confirmed(results.err(failure), "refused"), {
		ok: false,
		err: failure,
	})
	assert.deepEqual(results.confirmed(results.ok(true), "refused"), {
		ok: true,
		value: undefined,
	})
	for (const value of [false, undefined]) {
		const refused = results.confirmed(results.ok(value), "refused")
		assert.equal(refused.ok, false)
		if (!refused.ok) assert.equal((refused.err as Error).message, "refused")
	}
})

test("start_async captures a callback result and synchronous start failure", async () => {
	let finish: (done: results.result<number>) => void = () => {}
	const pending = results.start_async<number>((done) => {
		finish = done
	})
	finish(results.ok(12))
	assert.deepEqual(await pending, { ok: true, value: 12 })

	const failure = new Error("start failed")
	assert.deepEqual(
		await results.start_async<number>(() => {
			throw failure
		}),
		{ ok: false, err: failure },
	)
})

class fake_stack {
	pages: fake_stack_page[] = []
	current: fake_stack_page | null = null
	outgoing: fake_stack_page | null = null
	mapped = false
	transition_running = false
	dropped_outgoing = 0
	handlers = new Map<number, () => void>()
	next_handler = 1

	add(name: string, visible: boolean) {
		const page = new fake_stack_page(this, name, visible)
		this.pages.push(page)
		if (!this.current && visible) this.current = page
		return page
	}

	connect(signal: string, handler: () => void) {
		assert.equal(signal, "notify::transition-running")
		const id = this.next_handler++
		this.handlers.set(id, handler)
		return id
	}

	disconnect(id: number) {
		assert.ok(this.handlers.delete(id))
	}

	get_first_child() {
		return this.pages[0] ?? null
	}

	get_child_by_name(name: string) {
		return this.pages.find((page) => page.name === name) ?? null
	}

	get visible_child() {
		return this.current
	}

	set visible_child(page: fake_stack_page | null) {
		if (!page?.visible) return
		this.switch_to(page)
	}

	switch_to(page: fake_stack_page | null) {
		if (page === this.current) return

		this.outgoing = this.mapped ? this.current : null
		this.current = page
		if (!this.outgoing) return

		this.transition_running = true
		for (const handler of [...this.handlers.values()]) handler()
	}

	finish_transition() {
		this.outgoing = null
		this.transition_running = false
		for (const handler of [...this.handlers.values()]) handler()
	}

	child_visibility_changed(page: fake_stack_page) {
		if (page === this.current && !page.visible)
			this.switch_to(this.pages.find((other) => other.visible) ?? null)
		if (page === this.outgoing && !page.visible) {
			this.outgoing = null
			this.dropped_outgoing += 1
		}
	}

	visible_names() {
		return this.pages.filter((page) => page.visible).map((page) => page.name)
	}
}

class fake_stack_page {
	declare stack: fake_stack
	declare name: string
	declare shown: boolean

	constructor(stack: fake_stack, name: string, visible: boolean) {
		this.stack = stack
		this.name = name
		this.shown = visible
	}

	get visible() {
		return this.shown
	}

	set visible(value: boolean) {
		if (value === this.shown) return
		this.shown = value
		this.stack.child_visibility_changed(this)
	}

	get_next_sibling() {
		const pages = this.stack.pages
		return pages[pages.indexOf(this) + 1] ?? null
	}
}

test("a bound stack lays out only its current page and keeps the outgoing page until the slide ends", async () => {
	const { bind_stack_page } = await load_module("lib/gtk.ts", {
		ags: {},
		"ags/gtk4": { Gtk: {} },
		"gi://Pango": { default: {} },
	})
	const [page, set_page] = gnim.createState("b")
	const stack = new fake_stack()
	for (const name of ["a", "b", "c"]) stack.add(name, true)

	const unbind = bind_stack_page(stack, page)
	assert.equal(stack.visible_child?.name, "b")
	assert.deepEqual(stack.visible_names(), ["b"])

	stack.mapped = true
	set_page("c")
	assert.equal(stack.visible_child?.name, "c")
	assert.equal(stack.transition_running, true)
	assert.deepEqual(stack.visible_names(), ["b", "c"])

	set_page("a")
	assert.equal(stack.visible_child?.name, "a")
	assert.deepEqual(stack.visible_names(), ["a", "b", "c"])

	stack.finish_transition()
	assert.deepEqual(stack.visible_names(), ["a"])
	assert.equal(stack.dropped_outgoing, 0)

	stack.mapped = false
	set_page("b")
	assert.equal(stack.transition_running, false)
	assert.deepEqual(stack.visible_names(), ["b"])

	unbind()
	assert.equal(stack.handlers.size, 0)

	set_page("c")
	assert.equal(stack.visible_child?.name, "b")
})
