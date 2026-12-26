import assert from "node:assert/strict"
import test from "node:test"

import { err } from "../../lib/result.ts"
import { tick } from "../helpers.ts"
import { start_main } from "./main_fixture.ts"

test("shell quit waits for desktop creation before flushing layout and resumes on a veto", async (t) => {
	const events: string[] = []
	const { quit, before_quit } = await start_main(() => {}, events)
	events.length = 0
	const ready = quit.options
	quit.options = err("write failed")
	const log = t.mock.method(console, "error", () => {})
	assert.equal(await before_quit(), false)
	assert.equal(log.mock.calls.length, 1)
	assert.deepEqual(events, ["stop creates", "resume creates"])

	events.length = 0
	quit.options = ready
	let finish: () => void
	quit.creations = new Promise((resolve) => {
		finish = resolve
	})
	const pending = before_quit()
	await tick()
	assert.deepEqual(events, ["stop creates"])
	finish!()
	assert.equal(await pending, true)
	assert.deepEqual(events, ["stop creates", "layout"])
})

test("unnamed monitors sharing an origin keep independent shell windows", async () => {
	const events: string[] = []
	const { first, second, monitors, live_windows, shutdown, sync, schedules } =
		await start_main(() => {}, events)
	assert.deepEqual(events, ["env", "css:init", "appearance", "bluetooth"])
	assert.equal(schedules(), 0)

	sync(monitors)
	assert.equal(schedules(), 1)
	const kinds = ["bar", "desktop", "dock", "context menu"]
	assert.deepEqual(
		live_windows(first).map((entry) => entry.kind),
		kinds,
	)
	assert.deepEqual(
		live_windows(second).map((entry) => entry.kind),
		kinds,
	)

	sync(monitors)
	assert.deepEqual(
		live_windows(first).map((entry) => entry.kind),
		kinds,
	)
	assert.deepEqual(
		live_windows(second).map((entry) => entry.kind),
		kinds,
	)

	monitors.shift()
	sync(monitors)
	assert.equal(schedules(), 1)
	assert.deepEqual(live_windows(first), [])
	assert.deepEqual(
		live_windows(second).map((entry) => entry.kind),
		kinds,
	)

	for (const stop of shutdown) stop()
	assert.deepEqual(live_windows(second), [])
})

test("a monitor query failure schedules popups immediately, before any retry", async () => {
	const state = await start_main(() => {}, [])
	assert.equal(state.schedules(), 0)
	state.failed()
	assert.equal(state.schedules(), 1)
	assert.equal(state.timeouts[0].cancelled, true)
	assert.deepEqual(state.live_windows(state.first), [])
	state.failed()
	state.sync(state.monitors)
	assert.equal(state.schedules(), 1)
	assert.equal(state.live_windows(state.first).length, 4)
})

test("fallback mounts every popup once even when a later monitor query succeeds", async () => {
	const state = await start_main(() => {}, [])
	const expected = [
		"date",
		"power",
		"verification",
		"notifications",
		"quick settings",
		"osd",
		"launcher",
		"overview",
		"preload",
	]
	assert.equal(state.schedules(), 0)
	assert.deepEqual(
		state.timeouts.map((timer) => timer.ms),
		[1000],
	)

	state.timeouts[0].callback()
	assert.equal(state.schedules(), 1)
	assert.deepEqual(state.popups, [])
	state.drain()
	assert.deepEqual(state.popups, expected)

	state.sync(state.monitors)
	assert.equal(state.schedules(), 0)
	state.drain()
	assert.deepEqual(state.popups, expected)
})
