import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import { emitter, gnim, tick } from "../helpers.ts"

const open_failure = "dock.trash.open: Failed to open or focus trash"
const refresh_failure = "dock.trash.refresh: Failed to refresh trash state"

type fake_trash = {
	open_error?: Error
	next_error?: Error
	close_error?: Error
	close_result?: boolean
	items?: number
	monitor_error?: Error
}

type fake_client = ReturnType<typeof client>

async function trash_fixture(
	t: TestContext,
	{
		id = "org.gnome.Nautilus.desktop",
		executable = "/usr/bin/nautilus",
		wm_class = "Nautilus",
		clients = [],
		focused_workspace = 3,
		launch_result = true,
		trash = {},
	}: {
		id?: string | null
		executable?: string | null
		wm_class?: string | null
		clients?: fake_client[]
		focused_workspace?: number | null
		launch_result?: boolean
		trash?: fake_trash
	} = {},
) {
	const calls: [string, ...any[]][] = []
	const errors: [string, unknown][] = []
	const has_items_values: boolean[] = []
	const monitors: { cancelled: number; changed?: () => void }[] = []
	const refresh = { calls: 0, cancels: 0, run: async () => {} }

	const hyprland = {
		clients,
		focusedWorkspace:
			focused_workspace == null ? null : { id: focused_workspace },
	}

	const app =
		id || executable
			? { get_id: () => id, get_executable: () => executable }
			: null

	let move = async (client, workspace) => {
		calls.push(["move", workspace, client])
		return result.ok(undefined)
	}

	const imports = {
		ags: gnim,
		"gi://Gio": {
			default: {
				FileQueryInfoFlags: { NONE: 0 },
				FileMonitorFlags: { WATCH_MOVES: 8 },
				File: { new_for_uri: () => trash_directory(trash, calls, monitors) },
				AppInfo: {
					get_default_for_type: (type, must_support_uris) => {
						calls.push(["default", type, must_support_uris])
						return app
					},
				},
				app_info_launch_default_for_uri_async: (uri, _ctx, _cancel, done) => {
					done(null, uri)
				},
				app_info_launch_default_for_uri_finish: (uri) => {
					calls.push(["launch", uri])
					return launch_result
				},
			},
		},
		"gi://GioUnix": {
			default: {
				DesktopAppInfo: {
					new: () => ({ get_startup_wm_class: () => wm_class }),
				},
			},
		},
		"gi://GLib": { default: { PRIORITY_DEFAULT: 0 } },
		"$lib/hyprland": { hyprland },
		"$lib/time": {
			debounce: (ms, fn) => {
				assert.equal(ms, 120)
				refresh.run = fn
				return {
					flush: fn,
					call: () => refresh.calls++,
					cancel: () => refresh.cancels++,
				}
			},
		},
		"$lib/windowing": {
			focus_client: async (target) => {
				target.focus()
				return result.ok(undefined)
			},
			get_client_workspace_id: (client) => client.workspace?.id ?? null,
			move_client_to_workspace: (...args: Parameters<typeof move>) =>
				move(...args),
		},
	}

	const file_operations = await load_module(
		"widget/Desktop/file_operations.ts",
		{
			...imports,
			"ags/gtk4": { Gdk: {} },
			"gi://GLib": {
				default: { UserDirectory: {}, get_user_special_dir: () => "/Desktop" },
			},
			"$lib/time": { timeout() {} },
			"$lib/files": {
				is_exists_error: () => false,
				is_io_error: () => false,
				local_file_uri_path: () => result.ok(null),
			},
		},
	)

	const trash_module = await load_module("widget/Dock/components/trash.tsx", {
		...imports,
		"widget/Desktop/file_operations": file_operations,
	})

	const logging = t.mock.method(
		console,
		"error",
		(tag: string, error: unknown) => {
			if (!String(tag).includes("ExperimentalWarning"))
				errors.push([tag, error])
		},
	)
	const { has_items } = trash_module
	const subscribe = () =>
		has_items.subscribe(() => has_items_values.push(has_items.peek()))
	return {
		calls,
		errors,
		restore_log: () => logging.mock.restore(),
		has_items_values,
		has_items,
		monitors,
		refresh,
		subscribe,
		click: trash_module.open_trash as () => void,
		open: async () => {
			trash_module.open_trash()
			await tick()
			return errors.filter(([tag]) => tag === open_failure)
		},
		read_trash: async () => {
			const release = subscribe()
			await tick()
			release()
			const failures = errors.filter(([tag]) => tag === refresh_failure)
			if (failures.length) return { ok: false, err: failures[0][1] }
			return { ok: true, value: has_items.peek() }
		},
		set_move: (fn) => {
			move = fn
		},
	}
}

function trash_directory(
	trash: fake_trash,
	calls: [string, ...any[]][],
	monitors: { cancelled: number; changed?: () => void }[],
) {
	return {
		enumerate_children_async: async () => {
			if (trash.open_error) throw trash.open_error
			return {
				next_files_async: async (count) => {
					calls.push(["next", count])
					if (trash.next_error) throw trash.next_error
					return Array.from(
						{ length: Math.min(count, trash.items ?? 0) },
						() => ({}),
					)
				},
				close_async: async () => {
					calls.push(["close"])
					if (trash.close_error) throw trash.close_error
					return trash.close_result ?? true
				},
			}
		},
		monitor_directory: (flags) => {
			if (trash.monitor_error) throw trash.monitor_error

			const monitor: { cancelled: number; changed?: () => void } = {
				cancelled: 0,
			}
			monitors.push(monitor)
			calls.push(["monitor", flags])
			return {
				connect: (signal, callback) => {
					assert.equal(signal, "changed")
					monitor.changed = callback
				},
				cancel: () => monitor.cancelled++,
			}
		},
	}
}

function client(title, class_name, workspace = 2) {
	let focuses = 0
	return {
		get_title: () => title,
		get_class: () => class_name,
		workspace: { id: workspace },
		address: "abc",
		focus: () => {
			focuses++
		},
		focuses: () => focuses,
	}
}

test("browser tab titled Trash is never moved or focused", async (t) => {
	const browser = client("Trash", "firefox")
	const fixture = await trash_fixture(t, { clients: [browser] })
	assert.deepEqual(await fixture.open(), [])
	assert.deepEqual(fixture.calls.at(-1), ["launch", "trash:///"])
	assert.equal(browser.focuses(), 0)
})

test("default Nautilus Trash window moves to focused workspace before focusing", async (t) => {
	const window = client("Trash", "org.gnome.Nautilus")
	const fixture = await trash_fixture(t, { clients: [window] })
	let finish_move
	fixture.set_move((target, workspace) => {
		fixture.calls.push(["move", workspace, target])
		return new Promise((resolve) => {
			finish_move = resolve
		})
	})

	assert.deepEqual(await fixture.open(), [])
	assert.deepEqual(fixture.calls, [
		["default", "inode/directory", false],
		["move", 3, window],
	])
	assert.equal(window.focuses(), 0)

	finish_move(result.ok(undefined))
	await tick()
	assert.deepEqual(fixture.errors, [])
	assert.equal(window.focuses(), 1)
})

test("Trash window already on the focused workspace is focused without moving", async (t) => {
	const window = client("Trash", "nautilus", 3)
	const fixture = await trash_fixture(t, { clients: [window] })
	assert.deepEqual(await fixture.open(), [])
	assert.deepEqual(fixture.calls, [["default", "inode/directory", false]])
	assert.equal(window.focuses(), 1)
})

test("StartupWMClass and executable basename identify the selected file manager", async (t) => {
	for (const [id, executable, wm_class, class_name] of [
		["org.kde.dolphin.desktop", "/usr/bin/dolphin", "dolphin", "dolphin"],
		[null, "/usr/bin/nautilus", null, "nautilus"],
		["org.kde.files.desktop", null, "DolphinFM", "dolphinfm"],
	]) {
		const window = client("Trash", class_name)
		const fixture = await trash_fixture(t, {
			id,
			executable,
			wm_class,
			clients: [window],
		})
		assert.deepEqual(await fixture.open(), [])
		assert.equal(window.focuses(), 1)
		assert.deepEqual(fixture.calls.at(-1), ["move", 3, window])
		assert.equal(
			fixture.calls.some(([kind]) => kind === "launch"),
			false,
		)
		fixture.restore_log()
	}
})

test("partial title and unmatched manager do not reuse a folder window", async (t) => {
	const folder = client("Trash project", "org.gnome.Nautilus")
	const other = client("Trash", "dolphin")
	const fixture = await trash_fixture(t, { clients: [folder, other] })
	assert.deepEqual(await fixture.open(), [])
	assert.deepEqual(fixture.calls.at(-1), ["launch", "trash:///"])
	assert.equal(folder.focuses() + other.focuses(), 0)
})

test("missing identity or focused workspace falls back without moving a client", async (t) => {
	const window = client("Trash", "Nautilus")
	const missing = await trash_fixture(t, {
		id: null,
		executable: null,
		clients: [window],
	})
	assert.deepEqual(await missing.open(), [])
	assert.deepEqual(missing.calls.at(-1), ["launch", "trash:///"])

	missing.restore_log()
	const no_workspace = await trash_fixture(t, {
		clients: [window],
		focused_workspace: null,
	})
	assert.deepEqual(await no_workspace.open(), [])
	assert.equal(
		no_workspace.calls.some(([kind]) => kind === "move"),
		false,
	)
	assert.deepEqual(no_workspace.calls.at(-1), ["launch", "trash:///"])
	assert.equal(window.focuses(), 0)
})

test("the trash action awaits a dynamic-address move result before focusing and reports failure", async (t) => {
	const window = client("Trash", "Nautilus")
	const folder = client("Home", "Nautilus")
	const fixture = await trash_fixture(t, { clients: [folder, window] })
	const commands: string[] = []
	let finish_move
	const windowing = await load_module("lib/windowing.ts", {
		ags: gnim,
		"ags/gtk4": { Gdk: {}, Gtk: {} },
		"gi://AstalHyprland": { default: {} },
		cairo: { default: {} },
		"$lib/app": { default: emitter() },
		"$lib/time": { idle() {} },
		"$lib/hyprland": {
			hyprland: emitter({ fields: { clients: [] } }),
			hyprland_command: (message) => {
				commands.push(message)
				return new Promise((resolve) => {
					finish_move = resolve
				})
			},
		},
	})
	fixture.set_move((target, workspace) => {
		fixture.calls.push(["move", workspace, target])
		return windowing.move_client_to_workspace(target, workspace)
	})

	window.address = "badc0de"
	fixture.click()
	await tick()
	assert.equal(fixture.calls.at(-1)?.[2], window)
	assert.deepEqual(commands, [
		'dispatch hl.dsp.window.move({ workspace = 3, follow = false, window = "address:0xbadc0de" })',
	])
	assert.equal(window.focuses(), 0)

	const rejected = new Error("move rejected")
	finish_move(result.err(rejected))
	await tick()
	assert.deepEqual(fixture.errors, [
		["windowing.move: Failed to move client", rejected],
		[open_failure, rejected],
	])
	assert.equal(window.focuses() + folder.focuses(), 0)
})

test("click remains fire-and-forget and logs launch failure", async (t) => {
	const fixture = await trash_fixture(t, { launch_result: false })
	assert.equal(fixture.click(), undefined)
	await tick()
	assert.equal(fixture.errors.length, 1)
	assert.equal(fixture.errors[0][0], open_failure)
	assert.match(
		(fixture.errors[0][1] as Error).message,
		/No application could open Trash/,
	)
})

test("launch exceptions are reported as open failures", async (t) => {
	const fixture = await trash_fixture(t)
	const thrown = new Error("no handler")
	const original = fixture.calls.push.bind(fixture.calls)
	fixture.calls.push = (...entries) => {
		if (entries[0][0] === "launch") throw thrown
		return original(...entries)
	}
	fixture.click()
	await tick()
	assert.deepEqual(fixture.errors, [[open_failure, thrown]])
})

test("trash state reads one item and always closes the enumeration", async (t) => {
	for (const items of [0, 20]) {
		const fixture = await trash_fixture(t, { trash: { items } })
		assert.deepEqual(await fixture.read_trash(), { ok: true, value: items > 0 })
		assert.deepEqual(fixture.calls, [["monitor", 8], ["next", 1], ["close"]])
		fixture.restore_log()
	}
})

test("trash state reports enumeration failures in finally order", async (t) => {
	const opened = new Error("no trash backend")
	const open_failed = await trash_fixture(t, { trash: { open_error: opened } })
	assert.deepEqual(await open_failed.read_trash(), { ok: false, err: opened })
	assert.deepEqual(open_failed.calls, [["monitor", 8]])
	assert.deepEqual(open_failed.has_items_values, [])
	open_failed.restore_log()

	const next = new Error("enumeration failed")
	const next_failed = await trash_fixture(t, { trash: { next_error: next } })
	assert.deepEqual(await next_failed.read_trash(), { ok: false, err: next })
	assert.deepEqual(next_failed.calls, [["monitor", 8], ["next", 1], ["close"]])
	next_failed.restore_log()

	const closed = new Error("close failed")
	const close_failed = await trash_fixture(t, {
		trash: { next_error: next, close_error: closed },
	})
	assert.deepEqual(await close_failed.read_trash(), { ok: false, err: closed })
	close_failed.restore_log()

	const close_false = await trash_fixture(t, {
		trash: { items: 1, close_result: false },
	})
	const closed_false = await close_false.read_trash()
	assert.equal(closed_false.ok, false)
	assert.equal(
		(closed_false.err as Error).message,
		"Failed to close Trash enumeration",
	)
	close_false.restore_log()

	const both_false = await trash_fixture(t, {
		trash: { next_error: next, close_result: false },
	})
	const both = await both_false.read_trash()
	assert.equal((both.err as Error).message, "Failed to close Trash enumeration")
})

test("the watcher is shared, refreshes on change and stops with its last user", async (t) => {
	const trash = { items: 1 }
	const fixture = await trash_fixture(t, { trash })
	assert.equal(fixture.has_items.peek(), false)
	assert.deepEqual(fixture.calls, [])

	const release_first = fixture.subscribe()
	const release_second = fixture.subscribe()
	await tick()
	assert.equal(fixture.monitors.length, 1)
	assert.deepEqual(fixture.calls, [["monitor", 8], ["next", 1], ["close"]])
	assert.deepEqual(fixture.has_items_values, [true, true])

	fixture.monitors[0].changed!()
	assert.equal(fixture.refresh.calls, 1)

	await fixture.refresh.run()
	assert.deepEqual(fixture.has_items_values, [true, true])

	release_first()
	assert.equal(fixture.monitors[0].cancelled, 0)
	assert.equal(fixture.refresh.cancels, 0)

	trash.items = 0
	fixture.monitors[0].changed!()
	await fixture.refresh.run()
	assert.deepEqual(fixture.has_items_values, [true, true, false])

	release_second()
	assert.equal(fixture.monitors[0].cancelled, 1)
	assert.equal(fixture.refresh.cancels, 1)

	const release_next = fixture.subscribe()
	assert.equal(fixture.monitors.length, 2)
	await tick()
	assert.deepEqual(fixture.has_items_values, [true, true, false])

	release_next()
	assert.equal(fixture.monitors[0].cancelled, 1)
	assert.equal(fixture.monitors[1].cancelled, 1)
	assert.equal(fixture.refresh.cancels, 2)
})

test("a refresh finishing after the last release does not publish state", async (t) => {
	const fixture = await trash_fixture(t, { trash: { items: 1 } })
	const release = fixture.subscribe()
	release()
	await tick()
	assert.deepEqual(fixture.has_items_values, [])
	assert.equal(fixture.has_items.peek(), false)

	const stop = fixture.subscribe()
	await tick()
	assert.deepEqual(fixture.has_items_values, [true])
	stop()
})

test("a failing directory monitor is logged and still refreshes once", async (t) => {
	const failure = new Error("no monitor")
	const fixture = await trash_fixture(t, { trash: { monitor_error: failure } })
	const stop = fixture.subscribe()
	await tick()
	assert.deepEqual(fixture.errors, [
		["dock.trash.watch: Failed to watch trash:///", failure],
	])
	assert.deepEqual(fixture.calls, [["next", 1], ["close"]])
	assert.equal(fixture.has_items.peek(), false)
	assert.deepEqual(fixture.has_items_values, [])
	stop()
})
