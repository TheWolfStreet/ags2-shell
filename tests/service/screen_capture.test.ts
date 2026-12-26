import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import { noop_timer, gobject_stub } from "../helpers.ts"

type fake_process = {
	callback?: (process: fake_process, result: object) => void
	force_exit(): void
	communicate_utf8_async(
		input: string | null,
		cancellable: unknown,
		callback: (...args: unknown[]) => void,
	): void
	communicate_utf8_finish(): [boolean, string, string]
	get_successful(): boolean
	get_if_signaled(): boolean
	get_exit_status(): number
}

type fake_notification = {
	body: string
	preview_image: string
	summary: string
}

type fake_recorder = {
	args: string[]
	signals: number[]
	kills: number
	handlers: Map<number, (...args: unknown[]) => void>
	connect(name: string, handler: (...args: unknown[]) => void): number
	disconnect(id: number): void
	signal(value: number): void
	kill(): void
	exit(code: number, signaled: boolean): void
}

function fake_recorder(args: string[]): fake_recorder {
	let next = 0
	return {
		args,
		signals: [],
		kills: 0,
		handlers: new Map(),
		connect(_name, handler) {
			this.handlers.set(++next, handler)
			return next
		},
		disconnect(id) {
			this.handlers.delete(id)
		},
		signal(value) {
			this.signals.push(value)
		},
		kill() {
			this.kills++
		},
		exit(code, signaled) {
			for (const handler of [...this.handlers.values()])
				handler(this, code, signaled)
		},
	}
}

async function service_fixture(
	t: TestContext,
	{
		copy_successful = true,
		capture_error = null as Error | null,
		finish_error = null as Error | null,
		start_error = null as Error | null,
		selection_successful = true,
		diagnostic = "",
		recording_size = 1024,
	} = {},
) {
	let resolve_pidof
	let hold_pidof = false
	const processes: fake_process[] = []
	const copies: unknown[] = []
	const commands: string[][] = []
	const notifications: fake_notification[] = []
	const errors: string[] = []
	const recorders: fake_recorder[] = []
	const deadlines = new Map<number, () => boolean>()
	const notified: string[] = []
	let next_deadline = 0
	let now = 0
	let advance: () => void

	const imports = {
		"ags/gobject": gobject_stub((name) => notified.push(name)),
		"$lib/subprocess": {
			communicate: (
				await load_module("lib/subprocess.ts", {
					"gi://Gio": { default: {} },
					"gi://GLib": { default: {} },
				})
			).communicate,
			run_command: (args: string[]) => {
				commands.push(args)
				if (args[0] === "grim" && capture_error)
					return Promise.resolve({ ok: false, err: capture_error })
				if (args[0] === "pidof" && hold_pidof)
					return new Promise((resolve) => {
						resolve_pidof = (value: string) => resolve({ ok: true, value })
					})
				return Promise.resolve({ ok: true, value: "" })
			},
		},
		"$lib/hyprland": { hyprland: { focusedMonitor: { name: "DP-1" } } },
		"ags/process": {
			subprocess: (args: string[]) => {
				const recorder = fake_recorder(args)
				recorders.push(recorder)
				return recorder
			},
		},
		"$lib/time": {
			interval: (_ms, fn) => {
				advance = fn
				return noop_timer()
			},
		},
		"$lib/app": {
			default: {
				connect: () => 1,
			},
		},
		"gi://GLib": {
			default: {
				PRIORITY_DEFAULT: 0,
				SOURCE_REMOVE: false,
				timeout_add: (priority, ms, callback) => {
					assert.equal(priority, 0)
					assert.equal(ms, 3000)
					const id = ++next_deadline
					deadlines.set(id, callback)
					return id
				},
				Source: {
					remove: (id: number) => {
						assert.ok(deadlines.delete(id))
					},
				},
				get_monotonic_time: () => now,
				DateTime: { new_now_local: () => ({ format: () => "time" }) },
				uuid_string_random: () => "uuid",
			},
		},
		"gi://Gio": {
			default: {
				SubprocessFlags: { NONE: 0, STDOUT_PIPE: 1, STDERR_PIPE: 2 },
				Subprocess: {
					new: () => {
						const process: fake_process = {
							force_exit() {
								this.callback?.(this, {})
							},
							communicate_utf8_async(_input, _cancellable, callback) {
								if (start_error) throw start_error
								this.callback = () => callback(this, {})
							},
							communicate_utf8_finish() {
								if (finish_error) throw finish_error
								return [true, "10,20 30x40", diagnostic] as [
									boolean,
									string,
									string,
								]
							},
							get_if_signaled: () => false,
							get_exit_status: () => 1,
							get_successful() {
								return selection_successful
							},
						}
						processes.push(process)
						return process
					},
				},
			},
		},
		"$lib/env": { default: { paths: { home: "/test" } } },
		"$lib/files": {
			ensure_directory: () => ({ ok: true }),
			file_size: () => ({ ok: true, value: recording_size }),
		},
		"$lib/clipboard": {
			copy_to_clipboard: async (content: unknown) => {
				copies.push(content)
				return copy_successful
					? { ok: true, value: undefined }
					: { ok: false, err: new Error("wl-copy failed") }
			},
		},
		"$lib/notification_daemon": {
			notify: async (value) => {
				notifications.push(value)
				return { ok: true }
			},
			notify_missing_programs: () => true,
		},
		"$lib/icons": { default: { fallback: { image: "image", video: "video" } } },
	}

	t.mock.method(console, "error", (message: string) => errors.push(message))
	const { screen_capture } = await load_module(
		"service/screen_capture.ts",
		imports,
	)
	return {
		service: screen_capture,
		advance(time: number) {
			now = time
			advance()
		},
		recorders,
		notified,
		deadline_count: () => deadlines.size,
		expire_deadline: () => {
			for (const [id, callback] of [...deadlines]) {
				deadlines.delete(id)
				assert.equal(callback(), false)
			}
		},
		processes,
		copies,
		commands,
		notifications,
		errors,
		hold_query: () => {
			hold_pidof = true
		},
		release_query: () => resolve_pidof(""),
	}
}

test("stopping recording while pidof is pending never starts slurp", async (t) => {
	const fixture = await service_fixture(t)
	fixture.hold_query()
	const started = fixture.service.start_recording({ scope: "area" })
	assert.equal(fixture.service.stop_recording().ok, true)
	fixture.release_query()
	assert.equal((await started).value, "cancelled")
	assert.equal(fixture.processes.length, 0)
})

test("shutdown while pidof is pending cancels screenshot before selection", async (t) => {
	const fixture = await service_fixture(t)
	fixture.hold_query()
	const screenshot = fixture.service.screenshot({ scope: "area" })
	await fixture.service.shutdown()
	fixture.release_query()
	assert.equal((await screenshot).value, "cancelled")
	assert.equal(fixture.processes.length, 0)
	assert.equal(
		fixture.commands.some((args) => args[0] === "grim"),
		false,
	)
})

test("shutdown after selector spawn cancels screenshot without grim", async (t) => {
	const fixture = await service_fixture(t)
	const screenshot = fixture.service.screenshot({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	assert.equal(fixture.processes.length, 1)

	await fixture.service.shutdown()
	assert.equal((await screenshot).value, "cancelled")
	assert.equal(
		fixture.commands.some((args) => args[0] === "grim"),
		false,
	)
})

test("shutdown after selector spawn cancels recording", async (t) => {
	const fixture = await service_fixture(t)
	const recording = fixture.service.start_recording({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	assert.equal(fixture.processes.length, 1)
	await fixture.service.shutdown()
	assert.equal((await recording).value, "cancelled")
})

test("stop after selector spawn cancels recording", async (t) => {
	const fixture = await service_fixture(t)
	const recording = fixture.service.start_recording({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	assert.equal(fixture.processes.length, 1)
	assert.equal(fixture.service.stop_recording().ok, true)
	assert.equal((await recording).value, "cancelled")
})

test("completed area selection captures via native finish callback", async (t) => {
	const fixture = await service_fixture(t)
	const screenshot = fixture.service.screenshot({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	fixture.processes[0].callback!(fixture.processes[0], {})
	assert.equal((await screenshot).value, "captured")
	assert.ok(
		fixture.commands.some(
			(args) => args[0] === "grim" && args[2] === "10,20 30x40",
		),
	)
})

test("focused screenshot after shutdown is canceled without capturing", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.shutdown()
	assert.equal((await fixture.service.screenshot()).value, "cancelled")
	assert.equal(
		fixture.commands.some((args) => args[0] === "grim"),
		false,
	)
})

test("screenshot copies the saved PNG to the clipboard and shows concise notification", async (t) => {
	const fixture = await service_fixture(t)
	assert.equal((await fixture.service.screenshot()).value, "captured")
	assert.deepEqual(fixture.copies, [
		{
			path: "/test/Pictures/Screenshots/time-uuid.png",
			mime_type: "image/png",
		},
	])
	assert.equal(fixture.notifications[0].body, "Saved to Pictures/Screenshots")
	assert.equal(
		fixture.notifications[0].preview_image,
		"/test/Pictures/Screenshots/time-uuid.png",
	)
})

test("failed clipboard provider exit is reported while the saved screenshot remains available", async (t) => {
	const fixture = await service_fixture(t, { copy_successful: false })
	assert.equal((await fixture.service.screenshot()).value, "captured")
	assert.deepEqual(fixture.errors, [
		"screen_capture.screenshot: Saved screenshot but failed to copy it",
	])
	assert.equal(fixture.notifications.length, 1)
})

test("failed grim capture returns its error without copying or notifying", async (t) => {
	const failure = new Error("grim exited 1")
	const fixture = await service_fixture(t, { capture_error: failure })
	const result = await fixture.service.screenshot()
	assert.equal(result.ok, false)
	assert.equal(result.err, failure)
	assert.deepEqual(fixture.errors, [
		"screen_capture.screenshot: Failed to take screenshot",
	])
	assert.equal(fixture.copies.length, 0)
	assert.equal(fixture.notifications.length, 0)
})

test("a selection exchange that cannot start returns its error and frees the selector", async (t) => {
	const failure = new Error("bad arguments")
	const fixture = await service_fixture(t, { start_error: failure })
	const result = await fixture.service.screenshot({ scope: "area" })
	assert.deepEqual(result, { ok: false, err: failure })
	assert.equal(
		fixture.commands.some((args) => args[0] === "grim"),
		false,
	)
	assert.equal(
		(await fixture.service.screenshot({ scope: "area" })).err,
		failure,
	)
	assert.equal(fixture.processes.length, 2)
})

test("a selector setup diagnostic is an error", async (t) => {
	const fixture = await service_fixture(t, {
		selection_successful: false,
		diagnostic: "no display",
	})
	const shot = fixture.service.screenshot({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	fixture.processes[0].callback!(fixture.processes[0], {})
	assert.match((await shot).err.message, /no display/)
})

test("an unsuccessful selector cancels without capturing", async (t) => {
	const fixture = await service_fixture(t, { selection_successful: false })
	const screenshot = fixture.service.screenshot({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	fixture.processes[0].callback!(fixture.processes[0], {})
	assert.equal((await screenshot).value, "cancelled")
	assert.equal(
		fixture.commands.some((args) => args[0] === "grim"),
		false,
	)
})

test("failed selection finish returns its error and frees the selector", async (t) => {
	const failure = new Error("slurp pipe broke")
	const fixture = await service_fixture(t, { finish_error: failure })
	const screenshot = fixture.service.screenshot({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	fixture.processes[0].callback!(fixture.processes[0], {})
	const result = await screenshot
	assert.equal(result.ok, false)
	assert.equal(result.err, failure)
	assert.equal(
		fixture.commands.some((args) => args[0] === "grim"),
		false,
	)

	const retry = fixture.service.screenshot({ scope: "area" })
	await Promise.resolve()
	await Promise.resolve()
	assert.equal(fixture.processes.length, 2)
	fixture.processes[1].callback!(fixture.processes[1], {})
	assert.equal((await retry).ok, false)
})

test("immediate shutdown cancels a focused start before launch", async (t) => {
	const fixture = await service_fixture(t)
	const start = fixture.service.start_recording()
	await fixture.service.shutdown()
	assert.equal((await start).value, "cancelled")
	assert.equal(fixture.recorders.length, 0)
	fixture.service.cancel_shutdown()
	assert.equal((await fixture.service.start_recording()).value, "started")
})

test("recording time follows elapsed seconds rather than callback count", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	fixture.advance(1000)
	assert.equal(fixture.service.timer, 0)
	fixture.advance(4200000)
	assert.equal(fixture.service.timer, 4)
})

test("focused recording starts once, clears the starting flag and records the output", async (t) => {
	const fixture = await service_fixture(t)
	const started = await fixture.service.start_recording()
	assert.equal(started.value, "started")
	assert.equal(fixture.service.starting, false)
	assert.equal(fixture.service.recording, true)
	assert.deepEqual(fixture.notified.slice(0, 3), [
		"starting",
		"recording",
		"starting",
	])
	assert.deepEqual(fixture.recorders[0].args, [
		"wf-recorder",
		"-o",
		"DP-1",
		"-f",
		"/test/Videos/Screencasting/time-uuid.mkv",
		"--pixel-format",
		"yuv420p",
	])

	const again = await fixture.service.start_recording()
	assert.equal(again.ok, false)
	assert.equal(fixture.recorders.length, 1)
})

test("stopping interrupts the recorder once and a clean exit announces the file", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	const recorder = fixture.recorders[0]
	assert.equal(fixture.service.stop_recording().ok, true)
	assert.equal(fixture.service.stop_recording().ok, true)
	assert.deepEqual(recorder.signals, [2])

	recorder.exit(0, false)
	assert.equal(fixture.service.recording, false)

	await Promise.resolve()
	assert.equal(fixture.notifications.at(-1)?.summary, "Recording saved")
	assert.deepEqual(fixture.errors, [])
})

test("a failed recorder exit is logged instead of announced", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	fixture.service.stop_recording()
	fixture.recorders[0].exit(1, false)
	await Promise.resolve()
	assert.equal(fixture.notifications.length, 0)
	assert.deepEqual(fixture.errors, [
		"screen_capture.recorder: Exited with status 1; output unavailable",
	])
})

test("an empty recording is not announced as a saved file", async (t) => {
	const fixture = await service_fixture(t, { recording_size: 0 })
	await fixture.service.start_recording()
	fixture.service.stop_recording()
	fixture.recorders[0].exit(0, false)
	await Promise.resolve()
	assert.equal(fixture.notifications.length, 0)
	assert.deepEqual(fixture.errors, [
		"screen_capture.recorder: Exited with status 0; output 0",
	])
})

test("a stale recorder exit cannot end a newer recording", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	const first = fixture.recorders[0]
	first.exit(0, false)
	await fixture.service.start_recording()
	first.exit(0, false)
	assert.equal(fixture.service.recording, true)
	assert.equal(fixture.recorders.length, 2)
})

test("shutdown interrupts an active recorder and a clean exit resolves quietly", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	const recorder = fixture.recorders[0]
	const stopped = fixture.service.shutdown()
	assert.deepEqual(recorder.signals, [2])

	recorder.exit(0, false)
	assert.deepEqual(await stopped, { ok: true, value: undefined })
	assert.equal(fixture.deadline_count(), 0)
	assert.deepEqual(fixture.errors, [])
	assert.equal(fixture.notifications.length, 0)
})

test("shutdown reports a recorder that exits with a failure", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	const stopped = fixture.service.shutdown()
	fixture.recorders[0].exit(1, false)
	const result = await stopped
	assert.equal(result.ok, false)
	assert.match(String(result.err), /Recorder exited with status 1/)
})

test("shutdown kills a recorder that ignores the interrupt", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	const recorder = fixture.recorders[0]
	const normal_handlers = recorder.handlers.size
	const stopped = fixture.service.shutdown()
	let settlements = 0
	void stopped.then(() => settlements++)
	assert.equal(recorder.handlers.size, normal_handlers + 1)
	fixture.expire_deadline()
	const result = await stopped
	assert.equal(settlements, 1)
	assert.equal(recorder.kills, 1)
	assert.equal(result.ok, false)
	assert.match(String(result.err), /did not exit after SIGINT/)
	assert.equal(fixture.deadline_count(), 0)
	assert.equal(recorder.handlers.size, normal_handlers)
	assert.equal(fixture.notifications.length, 0)

	recorder.exit(0, false)
	await Promise.resolve()
	assert.equal(recorder.kills, 1)
	assert.equal(fixture.notifications.length, 0)
	assert.equal(settlements, 1)
	assert.equal(await stopped, result)
})

test("shutdown after a requested stop does not interrupt twice", async (t) => {
	const fixture = await service_fixture(t)
	await fixture.service.start_recording()
	const recorder = fixture.recorders[0]
	fixture.service.stop_recording()
	const stopped = fixture.service.shutdown()
	assert.deepEqual(recorder.signals, [2])
	recorder.exit(0, false)
	assert.equal((await stopped).ok, true)
})
