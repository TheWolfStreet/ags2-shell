import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import { glib_clock, capture_log, tick as next_tick } from "../helpers.ts"

async function load() {
	const clock = glib_clock()
	const module = await load_module("lib/time.ts", {
		"gi://GLib": { default: clock.glib },
	})
	return { module, ...clock }
}

test("canceling an interval removes both immediate and repeating sources", async () => {
	const { module, sources } = await load()
	let calls = 0
	const timer = module.interval(100, () => calls++)
	assert.equal(sources.size, 2)
	timer.cancel()
	timer.cancel()
	assert.equal(sources.size, 0)
	assert.equal(calls, 0)
})

test("interval cancellation after its first tick removes the live source", async () => {
	const { module, sources, tick } = await load()
	let calls = 0
	const timer = module.interval(100, () => calls++)
	tick(2)
	tick(1)
	assert.equal(calls, 2)
	timer.cancel()
	assert.equal(sources.size, 0)
})

test("completed one-shots can be canceled without removing stale source IDs", async () => {
	const { module, sources, tick } = await load()
	let calls = 0
	const timer = module.timeout(100, () => calls++)
	tick(1)
	timer.cancel()
	assert.equal(calls, 1)
	assert.equal(sources.size, 0)
})

test("one-shots use default priority and delay and log callback failures", async (t) => {
	const { module, added, removed, tick } = await load()
	const logged: unknown[][] = []
	t.mock.method(console, "error", capture_log(logged))
	const failed = new Error("callback")
	const timer = module.timeout(250, () => {
		throw failed
	})
	assert.deepEqual(added, ["1:timeout:0:250"])
	assert.equal(tick(1), false)
	timer.cancel()
	assert.deepEqual(logged, [["timer: Callback failed", failed]])
	assert.deepEqual(removed, [])
})

test("one-shot cancellation removes only a still-pending source", async () => {
	const { module, sources, removed, tick } = await load()
	const timer = module.timeout(16, () => {})
	timer.cancel()
	timer.cancel()
	assert.deepEqual(removed, [1])
	assert.equal(sources.size, 0)
	const completed = module.timeout(20, () => {})
	assert.equal(tick(2), false)
	completed.cancel()
	assert.deepEqual(removed, [1])
})

test("debounce runs only the latest request and flush cancels delayed work", async () => {
	const { module, sources, tick } = await load()
	const calls: number[] = []
	const delayed = module.debounce(100, (value) => {
		calls.push(value)
	})
	delayed.call(1)
	delayed.call(2)
	assert.equal(sources.size, 1)

	tick(2)
	assert.equal(delayed.pending, false)
	assert.deepEqual(calls, [2])

	delayed.call(3)
	delayed.flush(4)
	assert.equal(sources.size, 0)
	assert.deepEqual(calls, [2, 4])
})

test("one-shots pick idle or timeout sources and intervals add an immediate idle", async () => {
	const { module, added, sources, tick } = await load()
	const calls: string[] = []
	const one_shots = [
		module.timeout(0, () => calls.push("zero")),
		module.idle(() => calls.push("idle")),
		module.timeout(-5, () => calls.push("negative")),
		module.timeout(30, () => calls.push("thirty")),
	]
	const repeating = module.interval(100, () => calls.push("hundred"))
	const fast = module.interval(0, () => calls.push("fast"))
	assert.deepEqual(
		added.map((entry) => entry.slice(entry.indexOf(":") + 1)).sort(),
		[
			"idle:200",
			"idle:200",
			"idle:200",
			"idle:200",
			"timeout:0:1",
			"timeout:0:1",
			"timeout:0:30",
			"timeout:0:100",
		].sort(),
	)

	for (const entry of added) {
		const id = Number(entry.split(":")[0])
		const repeating_source =
			added.slice(4).includes(entry) && entry.includes(":timeout:")
		assert.equal(tick(id), repeating_source)
	}
	assert.deepEqual(
		calls.sort(),
		[
			"zero",
			"idle",
			"negative",
			"thirty",
			"hundred",
			"hundred",
			"fast",
			"fast",
		].sort(),
	)
	assert.equal(sources.size, 2)
	for (const timer of [...one_shots, repeating, fast]) timer.cancel()
	assert.equal(sources.size, 0)
})

test("an interval canceled inside its callback stops repeating and skips its first run", async () => {
	const { module, sources, added, tick } = await load()
	let calls = 0
	const timer = module.interval(100, () => {
		calls++
		timer.cancel()
	})
	assert.deepEqual(
		added.map((entry) => entry.slice(entry.indexOf(":") + 1)).sort(),
		["idle:200", "timeout:0:100"],
	)
	const idle = Number(
		added.find((entry) => entry.includes(":idle:"))!.split(":")[0],
	)
	assert.equal(tick(idle), false)
	assert.equal(calls, 1)
	assert.equal(sources.size, 0)
	timer.cancel()
	assert.equal(calls, 1)
})

test("failing callbacks and rejected promises are logged and keep the timer alive", async (t) => {
	const { module, tick } = await load()
	const logged: unknown[][] = []
	t.mock.method(console, "error", capture_log(logged))
	const thrown = new Error("thrown")
	const rejected = new Error("rejected")
	module.interval(10, () => {
		throw thrown
	})
	module.timeout(10, () => Promise.reject(rejected))
	module.timeout(10, () => Promise.resolve(1))
	assert.equal(tick(1), true)
	assert.equal(tick(3), false)
	assert.equal(tick(4), false)
	assert.deepEqual(logged, [["timer: Callback failed", thrown]])

	await next_tick()
	assert.deepEqual(logged, [
		["timer: Callback failed", thrown],
		["timer: Callback failed", rejected],
	])
})

test("clock text pads minutes only when hours are shown", async () => {
	const { module } = await load()
	assert.deepEqual(
		[
			module.seconds_per_minute,
			module.seconds_per_hour,
			module.seconds_per_day,
		],
		[60, 3600, 86_400],
	)
	assert.deepEqual([0, 1, 2].map(module.retry_delay_ms), [5000, 15_000, 45_000])
	assert.equal(module.format_clock(0), "0:00")
	assert.equal(module.format_clock(65.9), "1:05")
	assert.equal(module.format_clock(3600), "1:00:00")
	assert.equal(module.format_clock(3725), "1:02:05")
})
