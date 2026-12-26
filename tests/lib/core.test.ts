import assert from "node:assert/strict"
import { fit_two_lines } from "../../lib/text.ts"
import test, { type TestContext } from "node:test"
import { createContext } from "node:vm"
import { createHash } from "node:crypto"

import { load_module } from "../load_module.ts"
import {
	gnim,
	emitter,
	capture_timer,
	capture_log,
	Variant,
	flush_ticks,
	type fake_timer as harness_timer,
} from "../helpers.ts"

function load(
	path: string,
	imports: Record<string, Record<string, unknown>>,
	logger: Partial<Console> = console,
) {
	return load_module(path, imports, createContext({ console: logger }))
}

async function with_files(imports) {
	return {
		...imports,
		"$lib/files": await load("lib/files.ts", {
			"gi://Gio": imports["gi://Gio"],
			"gi://GLib": imports["gi://GLib"],
		}),
	}
}

type emitter = ReturnType<typeof emitter>
type notification_action = { id: string; label: string }

type stored_record = {
	summary: string
	body: string
	transient: boolean
	resident: boolean
	actions: notification_action[]
}

type daemon_notification = emitter & {
	get_actions(): notification_action[]
	summary?: string
	body?: string
}

type dbus_call = {
	destination: string
	path: string
	iface: string
	method: string
	args: any
}

function notification_fixture({
	owner = ":1.shell",
	stored = null,
}: { owner?: string; stored?: stored_record[] | null } = {}) {
	const shell = emitter()
	const daemon = Object.assign(emitter(), {
		current: null as daemon_notification | null,
		get_notification() {
			return this.current
		},
	})

	const make_notification = (record: stored_record) =>
		Object.assign(emitter(), {
			id: 7,
			summary: record.summary,
			body: record.body,
			transient: record.transient,
			resident: record.resident,
			get_actions: () => record.actions,
			dismiss_count: 0,
			dismiss() {
				this.dismiss_count++
				daemon.current = null
				if (stored) stored.length = 0
				daemon.emit("resolved", 7)
			},
		})
	if (stored?.length) daemon.current = make_notification(stored[0])

	const callbacks: string[][] = []
	const calls: dbus_call[] = []
	const timers: harness_timer[] = []
	const session = {
		get_unique_name: () => ":1.shell",
		async call(
			destination,
			path,
			iface,
			method,
			args,
			_reply,
			_flags,
			_ms,
			_cancellable,
		) {
			calls.push({ destination, path, iface, method, args })
			if (method === "Notify" && stored) {
				const [, , , summary, body, pairs, hints] = args.value
				const record = {
					summary,
					body,
					transient: hints.transient?.value === true,
					resident: hints.resident?.value === true,
					actions: Array.from(
						{ length: pairs.length / 2 },
						(_value, index) => ({
							id: pairs[2 * index],
							label: pairs[2 * index + 1],
						}),
					),
				}
				if (!record.transient) stored.splice(0, stored.length, record)
				daemon.current = make_notification(record)
			}
			return {
				recursiveUnpack: () => (method === "GetNameOwner" ? [owner] : [7]),
			}
		},
	}

	const imports = {
		ags: { ...gnim },
		"ags/process": {
			execAsync: (args) => {
				callbacks.push(args)
				return Promise.resolve("")
			},
		},
		"$lib/app": { default: shell },
		"$lib/time": {
			timeout: capture_timer(timers),
		},
		"$lib/subprocess": {
			has_program: (name) => !name.startsWith("missing"),
		},
		"gi://AstalNotifd": { default: { get_default: () => daemon } },
		"gi://Gio": { default: { DBus: { session }, DBusCallFlags: { NONE: 0 } } },
		"gi://GLib": {
			default: {
				Variant,
				VariantType: class {},
				uuid_string_random: (() => {
					let n = 0
					return () => `opaque-${++n}`
				})(),
			},
		},
	}
	return { shell, daemon, calls, callbacks, timers, imports }
}

test("notification actions execute only bound argument arrays, then detach on replacement", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	const notification = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
		resident: false,
		dismiss_count: 0,
		dismiss() {
			this.dismiss_count++
			fixture.daemon.current = null
			fixture.daemon.emit("resolved", 7)
		},
	})

	notification.connect("invoked", () => {
		if (!notification.resident) notification.dismiss()
	})
	fixture.daemon.current = notification
	const old_call = fixture.imports["gi://Gio"].default.DBus.session.call
	fixture.imports["gi://Gio"].default.DBus.session.call = (...args) => {
		if (args[3] === "Notify")
			notification.resident = args[4].value[6].resident?.value === true
		return old_call(...args)
	}

	const result = await module.notify({
		actions: [{ label: "View", argv: ["xdg-open", "file with space"] }],
	})
	assert.equal(result.ok, true)
	assert.equal(fixture.calls[1].destination, ":1.shell")
	assert.equal(fixture.calls[1].args.value[6].transient, undefined)
	assert.equal(fixture.calls[1].args.value[6].resident.value, true)

	notification.emit("invoked", "arbitrary executable")
	assert.equal(fixture.callbacks.length, 0)
	assert.equal(notification.dismiss_count, 0)

	notification.emit("invoked", "ags2-shell:opaque-1")
	assert.deepEqual(
		fixture.callbacks.map((argv) => Array.from(argv)),
		[["xdg-open", "file with space"]],
	)
	assert.equal(notification.dismiss_count, 1)
	assert.equal(fixture.daemon.listeners.size, 0)
	assert.equal(notification.listeners.size, 1)

	notification.emit("invoked", "ags2-shell:opaque-1")
	assert.equal(fixture.callbacks.length, 1)
})

test("notification replacement detaches bound action handler", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	const notification = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
	})
	fixture.daemon.current = notification
	assert.equal(
		(
			await module.notify({
				actions: [{ label: "View", argv: ["xdg-open", "file"] }],
			})
		).ok,
		true,
	)

	fixture.daemon.current = Object.assign(emitter(), { get_actions: () => [] })
	fixture.daemon.emit("notified", 7, true)
	assert.equal(fixture.daemon.listeners.size, 0)
	assert.equal(notification.listeners.size, 0)

	notification.emit("invoked", "ags2-shell:opaque-1")
	assert.equal(fixture.callbacks.length, 0)
})

test("competing daemon cannot receive executable actions or leave listeners", async () => {
	const fixture = notification_fixture({ owner: ":1.other" })
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	const result = await module.notify({
		actions: [{ label: "View", argv: ["xdg-open", "file"] }],
	})
	assert.equal(result.ok, false)
	assert.deepEqual(
		fixture.calls.map((call) => call.method),
		["GetNameOwner"],
	)
	assert.equal(fixture.daemon.listeners.size, 0)
})

test("replaced notification with different action keys is refused", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	fixture.daemon.current = Object.assign(emitter(), {
		get_actions: () => [{ id: "other", label: "View" }],
	})
	const result = await module.notify({
		actions: [{ label: "View", argv: ["xdg-open", "file"] }],
	})
	assert.equal(result.ok, false)
	assert.equal(fixture.daemon.listeners.size, 0)

	fixture.daemon.current!.emit("invoked", "other")
	assert.equal(fixture.callbacks.length, 0)
})

test("notification missing one of the sent actions is refused", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	fixture.daemon.current = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
	})
	const result = await module.notify({
		actions: [
			{ label: "View", argv: ["xdg-open", "file"] },
			{ label: "Copy", argv: ["wl-copy", "file"] },
		],
	})
	assert.equal(result.ok, false)
	assert.equal(fixture.daemon.listeners.size, 0)
	assert.equal(
		module.notification_action_available("ags2-shell:opaque-1"),
		false,
	)
})

test("dismissed notification releases its actions before any click", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	const notification = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
	})
	fixture.daemon.current = notification
	const result = await module.notify({
		actions: [{ label: "View", argv: ["xdg-open", "file"] }],
	})
	assert.equal(result.ok, true)
	assert.equal(
		module.notification_action_available("ags2-shell:opaque-1"),
		true,
	)

	fixture.daemon.emit("resolved", 7)
	assert.equal(
		module.notification_action_available("ags2-shell:opaque-1"),
		false,
	)
	assert.equal(fixture.daemon.listeners.size, 0)
	assert.equal(notification.listeners.size, 0)

	notification.emit("invoked", "ags2-shell:opaque-1")
	assert.equal(fixture.callbacks.length, 0)
})

test("pending notification attachment expires and disconnects", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	const pending = module.notify({
		actions: [{ label: "View", argv: ["xdg-open", "file"] }],
	})
	for (let i = 0; i < 20 && fixture.daemon.listeners.size < 2; i++)
		await Promise.resolve()
	assert.equal(fixture.daemon.listeners.size, 2)

	fixture.timers[0].callback()
	const result = await pending
	assert.equal(result.ok, false)
	assert.equal(fixture.daemon.listeners.size, 0)
})

test("shutdown detaches active notification actions", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	fixture.daemon.current = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
	})
	assert.equal(
		(
			await module.notify({
				actions: [{ label: "View", argv: ["xdg-open", "file"] }],
			})
		).ok,
		true,
	)

	fixture.shell.emit("shutdown")
	assert.equal(fixture.daemon.listeners.size, 0)
	assert.equal(fixture.daemon.current!.listeners.size, 0)
	assert.equal((await module.notify({ summary: "late" })).ok, false)
})

function fail_bus_method(
	h: ReturnType<typeof notification_fixture>,
	method: string,
	error: Error,
) {
	const session = h.imports["gi://Gio"].default.DBus.session
	const call = session.call
	session.call = async (...args) => {
		const reply = await call(...args)
		if (args[3] === method) throw error
		return reply
	}
}

test("notification bus failures are returned with their cause", async () => {
	const unavailable = notification_fixture()
	const no_bus = new Error("no session bus")
	Object.defineProperty(
		unavailable.imports["gi://Gio"].default.DBus,
		"session",
		{
			get() {
				throw no_bus
			},
		},
	)
	const offline = await load("lib/notification_daemon.ts", unavailable.imports)
	assert.deepEqual(await offline.notify({ summary: "x" }), {
		ok: false,
		err: no_bus,
	})

	const owner = notification_fixture()
	const owner_error = new Error("name has no owner")
	fail_bus_method(owner, "GetNameOwner", owner_error)
	const owner_module = await load("lib/notification_daemon.ts", owner.imports)
	assert.deepEqual(
		await owner_module.notify({
			actions: [{ label: "View", argv: ["xdg-open", "file"] }],
		}),
		{ ok: false, err: owner_error },
	)
	assert.deepEqual(
		owner.calls.map((call) => call.method),
		["GetNameOwner"],
	)
	assert.equal(owner.daemon.listeners.size, 0)

	const sent = notification_fixture()
	const notify_error = new Error("daemon timed out")
	fail_bus_method(sent, "Notify", notify_error)
	const sent_module = await load("lib/notification_daemon.ts", sent.imports)
	assert.deepEqual(await sent_module.notify({ summary: "x" }), {
		ok: false,
		err: notify_error,
	})
	assert.equal(sent.calls[0].destination, "org.freedesktop.Notifications")
	assert.equal(sent.calls[0].path, "/org/freedesktop/Notifications")
})

test("a bus call that cannot start is returned, not rejected", async () => {
	const fixture = notification_fixture()
	const start_error = new Error("invalid arguments")
	fixture.imports["gi://Gio"].default.DBus.session.call = () => {
		throw start_error
	}
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	assert.deepEqual(await module.notify({ summary: "x" }), {
		ok: false,
		err: start_error,
	})
	assert.deepEqual(await module.notification_name_owner(), {
		ok: false,
		err: start_error,
	})
})

test("notification calls address the bus daemon, then the owned service", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	fixture.daemon.current = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
	})
	assert.equal(
		(
			await module.notify({
				actions: [{ label: "View", argv: ["xdg-open", "file"] }],
			})
		).ok,
		true,
	)
	assert.deepEqual(
		fixture.calls.map(({ destination, path, iface, method }) => [
			destination,
			path,
			iface,
			method,
		]),
		[
			[
				"org.freedesktop.DBus",
				"/org/freedesktop/DBus",
				"org.freedesktop.DBus",
				"GetNameOwner",
			],
			[
				":1.shell",
				"/org/freedesktop/Notifications",
				"org.freedesktop.Notifications",
				"Notify",
			],
		],
	)
	assert.deepEqual(Array.from(fixture.calls[0].args.value), [
		"org.freedesktop.Notifications",
	])
	fixture.shell.emit("shutdown")
})

test("actions without a label or program are refused before Notify", async () => {
	for (const action of [
		{ label: " ", argv: ["xdg-open"] },
		{ label: "View", argv: [] },
		{ label: "View", argv: [""] },
	]) {
		const fixture = notification_fixture()
		const module = await load("lib/notification_daemon.ts", fixture.imports)
		const result = await module.notify({ actions: [action] })
		assert.equal(result.ok, false)
		assert.equal(
			result.err.message,
			"Notification actions require a label and a program",
		)
		assert.deepEqual(
			fixture.calls.map((call) => call.method),
			["GetNameOwner"],
		)
		assert.equal(fixture.daemon.listeners.size, 0)
	}
})

test("shutdown while Notify is in flight refuses to bind actions", async () => {
	const fixture = notification_fixture()
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	fixture.daemon.current = Object.assign(emitter(), {
		get_actions: () => [{ id: "ags2-shell:opaque-1", label: "View" }],
	})

	const session = fixture.imports["gi://Gio"].default.DBus.session
	const call = session.call
	session.call = (...args) => {
		if (args[3] === "Notify") fixture.shell.emit("shutdown")
		return call(...args)
	}

	const result = await module.notify({
		actions: [{ label: "View", argv: ["xdg-open", "file"] }],
	})
	assert.equal(result.ok, false)
	assert.equal(
		result.err.message,
		"Notification service shut down before actions were ready",
	)
	assert.equal(fixture.daemon.listeners.size, 0)
	assert.equal(
		module.notification_action_available("ags2-shell:opaque-1"),
		false,
	)

	const sent = fixture.calls.length
	const late = await module.notify({ summary: "late" })
	assert.equal(late.ok, false)
	assert.equal(late.err.message, "Notification service is shutting down")
	assert.equal(fixture.calls.length, sent)
})

test("native persistence retains capture text, not executable action bindings", async () => {
	const stored: stored_record[] = []
	const fixture = notification_fixture({ stored })
	const module = await load("lib/notification_daemon.ts", fixture.imports)
	const pending = module.notify({
		summary: "Screenshot saved",
		body: "Saved to /home/user/Pictures/full-name.png",
		actions: [
			{
				label: "Open",
				argv: ["xdg-open", "/home/user/Pictures/full-name.png"],
			},
		],
	})

	const result = await pending
	assert.equal(result.ok, true)
	assert.equal(stored.length, 1)
	assert.equal(stored[0].transient, false)
	assert.equal(stored[0].resident, true)
	const key = stored[0].actions[0].id
	assert.match(key, /^ags2-shell:/)
	assert.equal(module.notification_action_available(key), true)
	assert.equal(module.notification_action_available("foreign-app-action"), true)

	fixture.daemon.current!.emit("invoked", "arbitrary-id")
	assert.equal(fixture.callbacks.length, 0)

	fixture.daemon.current!.emit("invoked", key)
	assert.deepEqual(
		fixture.callbacks.map((argv) => Array.from(argv)),
		[["xdg-open", "/home/user/Pictures/full-name.png"]],
	)
	assert.equal(fixture.daemon.current, null)
	assert.equal(module.notification_action_available(key), false)

	const capture = notification_fixture({ stored })
	const current = await load("lib/notification_daemon.ts", capture.imports)
	assert.equal(
		(
			await current.notify({
				summary: "Recording saved",
				body: "Saved to /home/user/Videos/long-name.mp4",
				actions: [
					{
						label: "Open",
						argv: ["xdg-open", "/home/user/Videos/long-name.mp4"],
					},
				],
			})
		).ok,
		true,
	)

	const expired_key = stored[0].actions[0].id
	assert.equal(current.notification_action_available(expired_key), true)

	const restarted = notification_fixture({ stored })
	const fresh = await load("lib/notification_daemon.ts", restarted.imports)
	assert.equal(restarted.daemon.current!.summary, "Recording saved")
	assert.equal(
		restarted.daemon.current!.body,
		"Saved to /home/user/Videos/long-name.mp4",
	)
	assert.equal(fresh.notification_action_available(expired_key), false)
	assert.equal(fresh.notification_action_available("foreign-app-action"), true)

	restarted.daemon.current!.emit("invoked", expired_key)
	assert.equal(restarted.callbacks.length, 0)

	fixture.shell.emit("shutdown")
	capture.shell.emit("shutdown")
	restarted.shell.emit("shutdown")
})

test("missing programs are warned about and reported in a critical notification", async (t) => {
	const fixture = notification_fixture()
	const warned: unknown[][] = []
	const errors: unknown[][] = []
	t.mock.method(console, "error", capture_log(errors))
	const module = await load("lib/notification_daemon.ts", fixture.imports, {
		error: (...args) => errors.push(args),
		warn: (...args) => warned.push(args),
	})
	assert.equal(
		module.notify_missing_programs("grim", "missing-a", "missing-b"),
		false,
	)
	assert.equal(module.notify_missing_programs("grim"), true)
	assert.deepEqual(warned, [
		["notifications.dependencies: Missing missing-a, missing-b"],
	])

	for (let i = 0; i < 5; i++) await Promise.resolve()
	assert.equal(fixture.calls.length, 1)
	const [app_name, , app_icon, summary, body, , hints] =
		fixture.calls[0].args.value
	assert.deepEqual(
		[app_name, app_icon, summary, body, hints.urgency.value],
		[
			"Error",
			"image-missing-symbolic",
			"Missing dependencies",
			"Could not locate missing-a, missing-b",
			2,
		],
	)

	fixture.shell.emit("shutdown")
	assert.equal(module.notify_missing_programs("missing-b", "missing-c"), false)

	for (let i = 0; i < 5; i++) await Promise.resolve()
	assert.deepEqual(
		errors.map(([tag, error]) => [tag, (error as Error).message]),
		[
			[
				"notifications.send: Failed to send notification",
				"Notification service is shutting down",
			],
		],
	)
})

function wallpaper_fixture({
	monitor_fails = false,
	initial_symlink = true,
}: { monitor_fails?: boolean; initial_symlink?: boolean } = {}) {
	const path = "/home/user/.config/background"
	const files = new Map<string, any>()
	const links = new Map<string, string>(
		initial_symlink ? [[path, "/home/user/important"]] : [],
	)
	files.set("/home/user/important", "IMPORTANT")
	if (!initial_symlink) files.set(path, "IMG existing")

	const timers: harness_timer[] = []
	const shell = emitter()
	const directory_monitor = Object.assign(emitter(), { cancel() {} })
	let revision = 0
	let release_conversion: (() => void) | null = null
	let decode_count = 0
	const preview_sizes: number[] = []
	const encoded: string[] = []
	const held: (() => void)[] = []
	let listings = 0
	let pending_refresh: (() => void) | null = null
	const faults = new Set<string>()

	class Missing extends Error {
		matches(_domain, code) {
			return code === 1
		}
	}

	const GioFile = class {
		name: string

		constructor(name: string) {
			this.name = name
		}

		get_path() {
			if (faults.has("remote-parent") && this.name === "/home/user/.config")
				return null
			return this.name
		}

		get_parent() {
			if (faults.has("no-parent") && this.name === path) return null
			return new GioFile(this.name.slice(0, this.name.lastIndexOf("/")))
		}

		query_exists() {
			return (
				this.name === "/home/user/.config" ||
				files.has(this.name) ||
				links.has(this.name)
			)
		}

		make_directory_with_parents() {
			if (faults.has("mkdir")) throw new Error("mkdir failed")
		}

		monitor_directory() {
			if (monitor_fails) throw new Error("monitor unavailable")
			return directory_monitor
		}

		query_info() {
			if (faults.has("inspect")) throw new Error("permission denied")
			const content = files.get(links.get(this.name) ?? this.name)
			if (content === undefined) throw new Missing("not found")
			return {
				get_file_type: () => 1,
				get_size: () =>
					content === "HUGE" && this.name.includes(".background-")
						? 64 * 1024 * 1024 + 1
						: content.length,
				get_attribute_uint64: () => revision,
				get_attribute_uint32: () => 0,
				get_attribute_string: () => "",
			}
		}

		async read_async() {
			if (faults.has("read-start")) throw new Error("read start failed")
			if (faults.has("read")) throw new Error("read failed")
			return {
				name: this.name,
				close: () => {
					if (faults.has("stream-close-throws")) throw new Error("close failed")
					return !faults.has("stream-close")
				},
			}
		}

		create() {
			if (faults.has("create")) throw new Error("create failed")

			assert.equal(files.has(this.name), false)
			files.set(this.name, "")
			const name = this.name
			return {
				data: "",
				close() {
					if (name.startsWith("/cache/")) {
						if (files.has(name)) files.set(name, this.data)
						return true
					}
					if (faults.has("staged-close-throws"))
						throw new Error("staged close failed")
					return !faults.has("staged-close")
				},
			}
		}

		move(target) {
			if (faults.has("move")) return false
			if (!files.has(this.name)) throw new Missing("not found")

			files.set(target.name, files.get(this.name))
			links.delete(target.name)
			files.delete(this.name)
			revision++
			return true
		}

		delete() {
			if (faults.has("delete")) return false
			if (!files.delete(this.name)) throw new Missing("not found")
			return true
		}

		enumerate_children() {
			listings++
			const names = [
				...new Set(
					[...files.keys()]
						.filter((name) => name.startsWith(`${this.name}/`))
						.map((name) => name.slice(this.name.length + 1).split("/")[0]),
				),
			]
			return {
				next_file: () => {
					const name = names.shift()
					return name === undefined ? null : { get_name: () => name }
				},
				close() {},
			}
		}

		replace_contents(content) {
			if (faults.has("replace-throws")) throw new Error("replace failed")
			if (faults.has("replace")) return [false, ""]

			files.set(this.name, content)
			links.delete(this.name)
			revision++
			return [true, ""]
		}
	}

	const imports = {
		"$lib/app": { default: shell },
		ags: { ...gnim },
		"$lib/subprocess": {
			has_program: (name) => !faults.has(`missing ${name}`),
			run_command: async (args) => {
				if (faults.has("convert"))
					return { ok: false, err: new Error("convert failed") }

				if (args[0] === "heif-dec") {
					assert.match(args.at(-1), /\.png$/)
					await new Promise<void>((resolve) => {
						release_conversion = resolve
					})
					files.set(args.at(-1), "IMG old")
				} else {
					assert.equal(args[0], "cp")
					files.set(args.at(-1), files.get(args.at(-2)))
				}
				return { ok: true, value: "" }
			},
		},
		"gi://Gio": {
			default: {
				File: { new_for_path: (name) => new GioFile(name) },
				FileType: { REGULAR: 1 },
				FileCreateFlags: { PRIVATE: 1, REPLACE_DESTINATION: 2 },
				FileCopyFlags: { OVERWRITE: 1 },
				FileMonitorFlags: { NONE: 0 },
				FileQueryInfoFlags: { NONE: 0, NOFOLLOW_SYMLINKS: 1 },
				IOErrorEnum: { NOT_FOUND: 1 },
				io_error_quark: () => 1,
			},
		},
		"gi://GLib": {
			default: {
				Error: Missing,
				ChecksumType: { SHA1: 0 },
				compute_checksum_for_string: (_type, text) =>
					createHash("sha1").update(text).digest("hex"),
				FileTest: { IS_SYMLINK: 1 },
				file_test: (name) => links.has(name),
				find_program_in_path: (name) =>
					faults.has(`missing ${name}`) ? null : name,
				PRIORITY_DEFAULT: 0,
				path_get_dirname: (name) => name.slice(0, name.lastIndexOf("/")),
				uuid_string_random: (() => {
					let n = 0
					return () => String(++n)
				})(),
			},
		},
		"gi://GdkPixbuf": {
			default: {
				Pixbuf: {
					get_file_info_async: (name, _cancellable, callback) => {
						if (faults.has("info-start")) throw new Error("info start failed")

						queueMicrotask(() => callback(null, { name }))
					},
					get_file_info_finish: ({ name }) => {
						if (faults.has("info")) throw new Error("info failed")

						const content = files.get(name)
						if (content === "WIDE") return [{}, 9000, 1080]
						if (content === "IMG 6000") return [{}, 6000, 6000]
						if (content === "IMG 6400") return [{}, 6400, 6400]
						return content?.startsWith("IMG") ? [{}, 1920, 1080] : [null, 0, 0]
					},
					new_from_stream_at_scale_async: (
						stream,
						width,
						_height,
						_aspect,
						_cancellable,
						callback,
					) => {
						if (faults.has("decode-start"))
							throw new Error("decode start failed")

						const content = files.get(stream.name)
						const finish = () => callback(null, { content })
						if (stream.name === path) {
							preview_sizes.push(width)
							held.push(finish)
							if (!faults.has("hold-preview")) queueMicrotask(held.pop()!)
							return
						}

						decode_count++
						assert.equal(width, 256)
						queueMicrotask(finish)
					},
					new_from_stream_finish: ({ content }) => {
						if (faults.has("no-image")) return null
						if (!content?.startsWith("IMG") || content === "IMG broken")
							throw new Error("invalid image")
						return {
							save_to_streamv_async(stream, _type, _keys, _values, _c, done) {
								stream.data = `PREVIEW ${content}`
								encoded.push(stream.data)
								const finish = () => done(null, {})
								if (faults.has("hold-encode")) held.push(finish)
								else queueMicrotask(finish)
							},
						}
					},
					save_to_stream_finish: () => true,
				},
			},
		},
		"$lib/env": {
			default: { paths: { home: "/home/user", cache: "/cache" } },
		},
		"$lib/time": {
			interval: capture_timer(timers),
			debounce: (_ms, callback) => ({
				call() {
					if (faults.has("defer-refresh")) pending_refresh = callback
					else callback()
				},
				cancel() {},
			}),
		},
	}
	return {
		path,
		files,
		links,
		faults,
		timers,
		imports,
		shell,
		directory_monitor,
		external_write(name, content) {
			files.set(name, content)
			revision++
		},
		get release_conversion() {
			return release_conversion
		},
		get decode_count() {
			return decode_count
		},
		preview_sizes,
		encoded,
		held,
		get listings() {
			return listings
		},
		flush_refresh() {
			pending_refresh?.()
			pending_refresh = null
		},
	}
}

test("wallpaper validates before commit and replaces symlink entry, not target", async () => {
	const fixture = wallpaper_fixture()
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
	)
	assert.equal(fixture.timers.length, 1)

	fixture.files.set("/home/user/invalid", "NOT-IMAGE")
	assert.equal((await module.set_wallpaper("/home/user/invalid")).ok, false)
	assert.equal(fixture.links.get(fixture.path), "/home/user/important")

	fixture.files.set("/home/user/valid", "IMG new")
	assert.equal((await module.set_wallpaper("/home/user/valid")).ok, true)
	assert.equal(fixture.files.get(fixture.path), "IMG new")

	fixture.files.set("/home/user/texture", "TEXTURE new")
	assert.equal((await module.set_wallpaper("/home/user/texture")).ok, false)
	assert.equal(fixture.files.get(fixture.path), "IMG new")
	assert.equal(fixture.files.get("/home/user/important"), "IMPORTANT")
	assert.equal(fixture.links.has(fixture.path), false)
	assert.equal(fixture.timers[0].cancelled, true)
})

test("oversized source, staged output, and dimensions cannot replace wallpaper", async () => {
	const fixture = wallpaper_fixture()
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
	)
	fixture.files.set("/home/user/good", "IMG good")
	assert.equal((await module.set_wallpaper("/home/user/good")).ok, true)
	assert.equal(fixture.decode_count, 1)

	fixture.files.set("/home/user/too-big", { length: 64 * 1024 * 1024 + 1 })
	assert.equal((await module.set_wallpaper("/home/user/too-big")).ok, false)

	fixture.files.set("/home/user/large-output", "HUGE")
	assert.equal(
		(await module.set_wallpaper("/home/user/large-output")).ok,
		false,
	)

	fixture.files.set("/home/user/wide", "WIDE")
	assert.equal((await module.set_wallpaper("/home/user/wide")).ok, false)
	assert.equal(fixture.decode_count, 1)

	fixture.files.set("/home/user/malformed", "IMG broken")
	assert.equal((await module.set_wallpaper("/home/user/malformed")).ok, false)
	assert.equal(fixture.decode_count, 2)
	assert.equal(fixture.files.get(fixture.path), "IMG good")
	assert.equal(
		[...fixture.files.keys()].some((name) => name.includes(".background-")),
		false,
	)
})

test("the setter accepts 6000x6000 and rejects dimensions above its 40 million pixel limit", async () => {
	const fixture = wallpaper_fixture()
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
	)
	fixture.files.set("/home/user/accepted", "IMG 6000")
	assert.equal((await module.set_wallpaper("/home/user/accepted")).ok, true)
	assert.equal(fixture.files.get(fixture.path), "IMG 6000")

	fixture.files.set("/home/user/rejected", "IMG 6400")
	assert.equal((await module.set_wallpaper("/home/user/rejected")).ok, false)
	assert.equal(fixture.files.get(fixture.path), "IMG 6000")
})

test("clearing wallpaper invalidates a pending conversion", async () => {
	const fixture = wallpaper_fixture()
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
	)
	fixture.files.set("/home/user/old.heic", "HEIC input")
	const pending = module.set_wallpaper("/home/user/old.heic")
	for (let i = 0; i < 12 && !fixture.release_conversion; i++)
		await Promise.resolve()
	assert.equal(typeof fixture.release_conversion, "function")
	assert.equal(module.clear_wallpaper().ok, true)
	assert.equal(fixture.timers[0].cancelled, true)

	fixture.release_conversion!()
	assert.equal((await pending).ok, true)
	assert.equal(fixture.files.get(fixture.path), "")
	assert.equal(
		[...fixture.files.keys()].some((name) => name.includes(".background-")),
		false,
	)
})

async function wallpaper_failure(
	t: TestContext,
	active: string[],
	name = "/home/user/next",
	content: unknown = "IMG next",
) {
	const fixture = wallpaper_fixture({ initial_symlink: false })
	const errors: unknown[][] = []
	const record = (...args) => errors.push(args)
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
		{
			error: record,
		},
	)
	if (content !== null) fixture.files.set(name, content)
	for (const fault of active) fixture.faults.add(fault)

	const error_mock = t.mock.method(console, "error", record)
	const outcome = await module.set_wallpaper(name).finally(() => {
		error_mock.mock.restore()
	})
	assert.equal(outcome.ok, false)
	assert.equal(fixture.files.get(fixture.path), "IMG existing")
	return { h: fixture, error: outcome.err as Error, errors }
}

function staged_files(h: ReturnType<typeof wallpaper_fixture>) {
	return [...h.files.keys()].filter((name) => name.includes(".background-"))
}

test("each wallpaper staging failure carries its reason and leaves nothing staged", async (t) => {
	const too_large =
		"Wallpaper must be nonempty and no larger than 67108864 bytes"
	const cases: [string[], string, string?, unknown?][] = [
		[[], "not found", "/home/user/absent", null],
		[[], too_large, "/home/user/too-big", { length: 64 * 1024 * 1024 + 1 }],
		[[], too_large, "/home/user/large-output", "HUGE"],
		[[], "Wallpaper format or dimensions are unsupported", undefined, "WIDE"],
		[["no-parent"], "Wallpaper destination has no parent directory"],
		[["remote-parent"], "Wallpaper destination is not a local directory"],
		[["mkdir"], "mkdir failed"],
		[["create"], "create failed"],
		[["staged-close"], "Failed to close temporary wallpaper"],
		[["staged-close-throws"], "staged close failed"],
		[["missing heif-dec"], "heif-dec not found", "/home/user/next.heic"],
		[["missing dwebp"], "dwebp not found", "/home/user/next.webp"],
		[["convert"], "convert failed"],
		[["info"], "info failed"],
		[["read"], "read failed"],
		[["info-start"], "info start failed"],
		[["read-start"], "read start failed"],
		[["decode-start"], "decode start failed"],
		[["no-image"], "Wallpaper decoder returned no image"],
		[["move"], "Failed to replace wallpaper"],
	]
	for (const [active, message, name, content] of cases) {
		const { h, error, errors } = await wallpaper_failure(
			t,
			active,
			name,
			content,
		)
		assert.equal(error.message, message, message)
		assert.deepEqual(staged_files(h), [], message)
		assert.equal(errors.length, 0, message)
	}
})

test("a failed validation close outranks the decode error, which is logged", async (t) => {
	const closed = await wallpaper_failure(t, ["stream-close"])
	assert.equal(closed.error.message, "Failed to close wallpaper stream")
	assert.equal(closed.error.cause, undefined)
	assert.equal(closed.errors.length, 0)

	const thrown = await wallpaper_failure(t, ["stream-close-throws", "no-image"])
	assert.equal(thrown.error.message, "Failed to close wallpaper stream")
	assert.equal((thrown.error.cause as Error).message, "close failed")
	assert.equal(thrown.errors.length, 1)
	assert.equal(
		thrown.errors[0][0],
		"wallpaper.decode: Failed to decode wallpaper",
	)
	assert.equal(
		(thrown.errors[0][1] as Error).message,
		"Wallpaper decoder returned no image",
	)
})

test("a staged wallpaper that cannot be removed is logged after a failure", async (t) => {
	const { h, error, errors } = await wallpaper_failure(t, ["move", "delete"])
	assert.equal(error.message, "Failed to replace wallpaper")
	assert.equal(staged_files(h).length, 1)
	assert.equal(errors.length, 1)
	assert.equal(
		errors[0][0],
		"wallpaper.set: Failed to remove temporary wallpaper",
	)
	assert.equal(
		(errors[0][1] as Error).message,
		"Temporary wallpaper was not removed",
	)
})

test("a superseded wallpaper that cannot be removed fails the setter", async () => {
	const fixture = wallpaper_fixture()
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
	)
	fixture.files.set("/home/user/old.heic", "HEIC input")
	const pending = module.set_wallpaper("/home/user/old.heic")
	for (let i = 0; i < 12 && !fixture.release_conversion; i++)
		await Promise.resolve()
	assert.equal(module.clear_wallpaper().ok, true)

	fixture.faults.add("delete")
	fixture.release_conversion!()
	const outcome = await pending
	assert.equal(outcome.ok, false)
	assert.equal(outcome.err.message, "Failed to remove temporary wallpaper")
	assert.equal(outcome.err.cause.message, "Temporary wallpaper was not removed")
	assert.equal(fixture.files.get(fixture.path), "")
	assert.equal(fixture.decode_count, 0)
})

test("a failed clear is logged and does not refresh the wallpaper", async (t) => {
	const cases = [
		["replace", "Failed to clear wallpaper"],
		["replace-throws", "replace failed"],
	]
	for (const [fault, message] of cases) {
		const fixture = wallpaper_fixture({ initial_symlink: false })
		const module = await load(
			"lib/wallpaper.ts",
			await with_files(fixture.imports),
		)
		const revision = module.wallpaper_revision.peek()
		fixture.faults.add(fault)
		const errors: unknown[][] = []
		const error_mock = t.mock.method(console, "error", (...args) =>
			errors.push(args),
		)
		const cleared = (() => {
			try {
				return module.clear_wallpaper()
			} finally {
				error_mock.mock.restore()
			}
		})()
		assert.equal(cleared.ok, false)
		assert.equal(cleared.err.message, message)
		assert.equal(errors.length, 1)
		assert.equal(errors[0][0], "wallpaper.clear: Failed to clear wallpaper")
		assert.equal(fixture.files.get(fixture.path), "IMG existing")
		assert.equal(module.wallpaper_revision.peek(), revision)
	}
})

async function preview_fixture(t) {
	const fixture = wallpaper_fixture({ initial_symlink: false })
	const errors: unknown[][] = []
	t.mock.method(console, "error", capture_log(errors))
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
		{
			error: (...args) => errors.push(args),
		},
	)

	const settle = () => flush_ticks({ turns: 4 })
	const preview = () => {
		const path = module.wallpaper_preview.peek()
		return path === null ? undefined : fixture.files.get(path)
	}
	const cached = () =>
		[...fixture.files.keys()]
			.filter((name) => name.startsWith("/cache/"))
			.sort()
	return { h: fixture, module, errors, settle, preview, cached }
}

test("a missing wallpaper preview is built once at the requested size and then reused", async (t) => {
	const { h, module, errors, settle, preview, cached } =
		await preview_fixture(t)
	h.files.set("/cache/wallpaper-preview.png", "PREVIEW legacy")
	h.files.set("/cache/wallpaper-preview.json", "{}")
	h.files.set("/cache/options.json", "{}")
	module.ensure_wallpaper_preview(1000)
	await settle()
	assert.equal(preview(), "PREVIEW IMG existing")
	assert.deepEqual(h.preview_sizes, [1000])
	assert.deepEqual(cached(), [
		"/cache/options.json",
		module.wallpaper_preview.peek(),
	])

	module.ensure_wallpaper_preview(800)
	module.ensure_wallpaper_preview(1000)
	await settle()
	assert.deepEqual(h.preview_sizes, [1000])

	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.deepEqual(h.preview_sizes, [1000, 1920])
	assert.equal(preview(), "PREVIEW IMG existing")
	assert.deepEqual(cached(), [
		"/cache/options.json",
		module.wallpaper_preview.peek(),
	])
	assert.deepEqual(errors, [])
})

test("a failed replacement preview cannot show the previous wallpaper", async (t) => {
	const { h, module, settle, preview } = await preview_fixture(t)
	module.ensure_wallpaper_preview(500)
	await settle()
	assert.equal(preview(), "PREVIEW IMG existing")

	h.files.set("/home/user/next", "IMG next")
	assert.equal((await module.set_wallpaper("/home/user/next")).ok, true)

	h.faults.add("create")
	module.ensure_wallpaper_preview(500)
	await settle()
	assert.equal(module.wallpaper_preview.peek(), null)
})

test("a wallpaper replaced while its preview builds ends with a current preview", async (t) => {
	const { h, module, errors, settle, preview, cached } =
		await preview_fixture(t)
	h.faults.add("hold-preview")
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.equal(h.held.length, 1)

	h.faults.delete("hold-preview")
	h.files.set("/home/user/next", "IMG next")
	assert.equal((await module.set_wallpaper("/home/user/next")).ok, true)

	module.ensure_wallpaper_preview(2560)
	h.held.pop()!()
	await settle()
	assert.equal(preview(), "PREVIEW IMG next")
	assert.deepEqual(cached(), [module.wallpaper_preview.peek()])
	assert.deepEqual(errors, [])
})

test("clearing the wallpaper drops its preview, even one still building", async (t) => {
	const { h, module, errors, settle, preview, cached } =
		await preview_fixture(t)
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.equal(preview(), "PREVIEW IMG existing")
	assert.equal(module.clear_wallpaper().ok, true)
	assert.deepEqual(cached(), [])

	h.files.set("/home/user/next", "IMG next")
	assert.equal((await module.set_wallpaper("/home/user/next")).ok, true)

	h.faults.add("hold-preview")
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.equal(module.clear_wallpaper().ok, true)

	h.held.pop()!()
	await settle()
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.deepEqual(cached(), [])
	assert.equal(preview(), undefined)
	assert.deepEqual(errors, [])
})

test("clearing the wallpaper while its preview decodes publishes nothing", async (t) => {
	const { h, module, errors, settle, preview, cached } =
		await preview_fixture(t)
	h.faults.add("defer-refresh")
	h.faults.add("hold-preview")
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.equal(module.clear_wallpaper().ok, true)

	h.held.pop()!()
	await settle()
	h.flush_refresh()
	await settle()
	assert.equal(preview(), undefined)
	assert.deepEqual(h.encoded, [])
	assert.deepEqual(cached(), [])
	assert.deepEqual(errors, [])
})

test("clearing the wallpaper while its preview encodes discards the staged file quietly", async (t) => {
	const { h, module, errors, settle, preview, cached } =
		await preview_fixture(t)
	h.faults.add("defer-refresh")
	h.faults.add("hold-encode")
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.equal(h.held.length, 1)
	assert.equal(module.clear_wallpaper().ok, true)

	h.held.pop()!()
	await settle()
	h.flush_refresh()
	await settle()
	assert.equal(preview(), undefined)
	assert.deepEqual(cached(), [])
	assert.deepEqual(errors, [])
})

test("a preview request made while another builds is honoured afterwards", async (t) => {
	const { h, module, errors, settle, preview } = await preview_fixture(t)
	h.faults.add("hold-preview")
	module.ensure_wallpaper_preview(1000)
	await settle()

	module.ensure_wallpaper_preview(2560)
	h.faults.delete("hold-preview")
	h.held.pop()!()
	await settle()
	assert.deepEqual(h.preview_sizes, [1000, 1920])
	assert.equal(preview(), "PREVIEW IMG existing")

	const published = module.wallpaper_preview.peek()
	module.ensure_wallpaper_preview(2560)
	await settle()
	assert.equal(module.wallpaper_preview.peek(), published)
	assert.equal(preview(), "PREVIEW IMG existing")
	assert.deepEqual(h.preview_sizes, [1000, 1920])
	assert.deepEqual(errors, [])
})

test("a wallpaper changed during preview decode is never encoded", async (t) => {
	const { h, module, errors, settle, preview, cached } =
		await preview_fixture(t)
	h.faults.add("hold-preview")
	module.ensure_wallpaper_preview(2560)
	await settle()

	h.faults.delete("hold-preview")
	h.external_write(h.path, "IMG next")
	h.directory_monitor.emit("changed", { get_path: () => h.path }, null)
	h.held.pop()!()
	await settle()
	assert.deepEqual(h.encoded, ["PREVIEW IMG next"])
	assert.equal(preview(), "PREVIEW IMG next")
	assert.deepEqual(cached(), [module.wallpaper_preview.peek()])
	assert.deepEqual(errors, [])
})

test("preview cleanup touches only its own cache files", async (t) => {
	const { h, module, errors, settle } = await preview_fixture(t)
	h.files.set("/cache/wallpaper-previews/kept.png", "KEEP")
	h.files.set("/cache/wallpaper-preview-notes.png", "KEEP")
	h.files.set("/cache/wallpaper-preview.png.1f-2a", "STALE")
	module.ensure_wallpaper_preview(1000)
	await settle()
	assert.equal(module.clear_wallpaper().ok, true)
	assert.deepEqual(
		[...h.files.keys()].filter((name) => name.startsWith("/cache/")).sort(),
		[
			"/cache/wallpaper-preview-notes.png",
			"/cache/wallpaper-previews/kept.png",
		],
	)
	assert.deepEqual(errors, [])
})

test("a cached preview is reused without listing the cache directory", async (t) => {
	const { h, module, errors, settle } = await preview_fixture(t)
	module.ensure_wallpaper_preview(1000)
	await settle()

	const listed = h.listings
	module.ensure_wallpaper_preview(1000)
	module.ensure_wallpaper_preview(800)
	await settle()
	assert.equal(h.listings, listed)
	assert.deepEqual(h.preview_sizes, [1000])
	assert.deepEqual(errors, [])
})

test("a failed directory monitor uses the fallback poll", async (t) => {
	const fixture = wallpaper_fixture({
		monitor_fails: true,
		initial_symlink: false,
	})
	const errors: unknown[][] = []
	t.mock.method(console, "error", capture_log(errors))
	await load("lib/wallpaper.ts", await with_files(fixture.imports), {
		error: (...args) => errors.push(args),
	})
	assert.equal(fixture.timers.length, 1)
	assert.equal(fixture.timers[0].ms, 1000)
	assert.equal(errors.length, 1)
})

test("a working monitor still polls symlink targets and stops after link replacement", async () => {
	const fixture = wallpaper_fixture()
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
	)
	assert.equal(fixture.timers.length, 1)

	const initial = module.wallpaper_revision.peek()
	fixture.external_write("/home/user/important", "UPDATED")
	fixture.timers[0].callback()
	assert.equal(module.wallpaper_revision.peek(), initial + 1)

	fixture.external_write(fixture.path, "IMG regular")
	fixture.links.delete(fixture.path)
	fixture.directory_monitor.emit(
		"changed",
		{ get_path: () => fixture.path },
		null,
	)
	assert.equal(module.wallpaper_revision.peek(), initial + 2)
	assert.equal(fixture.timers[0].cancelled, true)
	assert.equal(fixture.timers.length, 1)
})

test("a regular wallpaper uses only its monitor until replaced by a symlink", async () => {
	const fixture = wallpaper_fixture({ initial_symlink: false })
	await load("lib/wallpaper.ts", await with_files(fixture.imports))
	assert.equal(fixture.timers.length, 0)

	fixture.links.set(fixture.path, "/home/user/important")
	fixture.directory_monitor.emit(
		"changed",
		{ get_path: () => fixture.path },
		null,
	)
	assert.equal(fixture.timers.length, 1)

	fixture.shell.emit("shutdown")
	assert.equal(fixture.timers[0].cancelled, true)
})

test("a missing wallpaper blanks the display but an inspection failure does not", async (t) => {
	const fixture = wallpaper_fixture({ initial_symlink: false })
	const errors: unknown[][] = []
	t.mock.method(console, "error", capture_log(errors))
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
		{ error: (...args) => errors.push(args) },
	)
	const changed = () =>
		fixture.directory_monitor.emit(
			"changed",
			{ get_path: () => fixture.path },
			null,
		)
	const initial = module.wallpaper_revision.peek()
	assert.equal(module.wallpaper_is_empty(), false)

	fixture.faults.add("inspect")
	changed()
	assert.equal(errors.length, 1)
	assert.equal(module.wallpaper_revision.peek(), initial)
	assert.equal(module.wallpaper_is_empty(), false)

	fixture.faults.delete("inspect")
	fixture.files.delete(fixture.path)
	changed()
	assert.equal(module.wallpaper_revision.peek(), initial + 1)
	assert.equal(module.wallpaper_is_empty(), true)

	fixture.external_write(fixture.path, "IMG back")
	changed()
	assert.equal(module.wallpaper_revision.peek(), initial + 2)
	assert.equal(module.wallpaper_is_empty(), false)
})

test("only changes naming the wallpaper refresh it and repeated stat failures log once", async (t) => {
	const fixture = wallpaper_fixture({ initial_symlink: false })
	const errors: unknown[][] = []
	t.mock.method(console, "error", capture_log(errors))
	const module = await load(
		"lib/wallpaper.ts",
		await with_files(fixture.imports),
		{
			error: (...args) => errors.push(args),
		},
	)

	const initial = module.wallpaper_revision.peek()
	const other = { get_path: () => "/home/user/.config/other" }
	const wallpaper = { get_path: () => fixture.path }
	fixture.external_write(fixture.path, "IMG changed")
	fixture.directory_monitor.emit("changed", other, null)
	assert.equal(module.wallpaper_revision.peek(), initial)

	fixture.directory_monitor.emit("changed", other, wallpaper)
	assert.equal(module.wallpaper_revision.peek(), initial + 1)

	fixture.directory_monitor.emit("changed", wallpaper, null)
	assert.equal(module.wallpaper_revision.peek(), initial + 1)

	fixture.files.delete(fixture.path)
	fixture.directory_monitor.emit("changed", wallpaper, null)
	assert.equal(module.wallpaper_revision.peek(), initial + 2)

	const query_info = fixture.imports["gi://Gio"].default.File.new_for_path
	fixture.imports["gi://Gio"].default.File.new_for_path = (name) => {
		const file = query_info(name)
		if (name === fixture.path)
			file.query_info = () => {
				throw new Error("permission denied")
			}
		return file
	}
	fixture.directory_monitor.emit("changed", wallpaper, null)
	fixture.directory_monitor.emit("changed", wallpaper, null)
	assert.equal(module.wallpaper_revision.peek(), initial + 2)
	assert.deepEqual(
		errors.map(([tag, error]) => [tag, (error as Error).message]),
		[["wallpaper: Failed to inspect wallpaper", "permission denied"]],
	)

	fixture.imports["gi://Gio"].default.File.new_for_path = query_info
	fixture.external_write(fixture.path, "IMG back")
	fixture.directory_monitor.emit("changed", wallpaper, null)
	assert.equal(module.wallpaper_revision.peek(), initial + 3)
	assert.equal(fixture.timers.length, 0)
})

test("names take two lines, break at words and keep their ending", () => {
	const within = (width: number) => (line: string) => [...line].length <= width
	const cases: [string, number, string, boolean][] = [
		["playfield", 12, "playfield", false],
		["flying_sprites.zip", 12, "flying_\nsprites.zip", false],
		["cafe-duet.mp3", 12, "cafe-\nduet.mp3", false],
		["untitled1.tar.xz", 12, "untitled1\n.tar.xz", false],
		["abcdefghijklmnop", 10, "abcdefghij\nklmnop", false],
		["intraday_trading_plan.md", 12, "intraday_tra\nding_plan.md", false],
		["intraday_trading_and_more.md", 12, "intraday_\ntradi…ore.md", true],
		["ab", 0, "", true],
		["a\nb\nc", 12, "a b c", true],
	]
	for (const [name, width, text, shortened] of cases)
		assert.deepEqual(fit_two_lines(name, within(width)), { text, shortened })

	const family = "👨‍👩‍👧"
	assert.equal(
		fit_two_lines(family.repeat(3), (line) => line.length <= family.length * 2)
			.text,
		`${family.repeat(2)}\n${family}`,
	)
})
