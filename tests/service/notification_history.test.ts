import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import { gnim, noop_timer, gobject_stub } from "../helpers.ts"

function notification(id: number, time: number, app = "App") {
	return {
		id,
		time,
		transient: false,
		dismissed: false,
		get_app_name: () => app,
		get_desktop_entry: () => "",
		dismiss() {
			this.dismissed = true
		},
	}
}

async function notifications_fixture(
	stored: ReturnType<typeof notification>[],
	owner = "",
) {
	const sources: { priority: number; delay: number; run: () => boolean }[] = []
	const ownership_checks: (() => void)[] = []
	const notified: string[] = []
	const handlers = new Map<string, () => void>()
	const [blacklist, set_blacklist] = gnim.createState(["Muted"])

	const imports = {
		"ags/gobject": gobject_stub((name) => notified.push(name)),
		"$lib/time": {
			timeout: (ms: number, callback: () => void) => {
				assert.equal(ms, 5000)
				ownership_checks.push(callback)
				return noop_timer()
			},
			unix_seconds: () => Math.floor(Date.now() / 1000),
		},
		"gi://AstalNotifd": { default: {} },
		"gi://Gio": {
			default: { DBus: { session: { get_unique_name: () => ":1.shell" } } },
		},
		"gi://GLib": {
			default: {
				PRIORITY_DEFAULT: 0,
				PRIORITY_DEFAULT_IDLE: 200,
				SOURCE_REMOVE: false,
				timeout_add: (priority, delay, callback) => {
					sources.push({
						priority,
						delay,
						run: callback,
					})
					return sources.length
				},
			},
		},
		"$lib/notification_daemon": {
			notification_daemon: {
				connect: (signal: string, callback: () => void) => {
					handlers.set(signal, callback)
					return handlers.size
				},
				get_notifications: () => stored.filter((item) => !item.dismissed),
			},
			notification_name_owner: async () => ({ ok: true, value: owner }),
		},
		"$shell/options": {
			default: {
				notifications: {
					blacklist,
				},
			},
		},
	}

	const { notification_manager } = await load_module(
		"service/notification_history.ts",
		imports,
	)
	return {
		manager: notification_manager,
		sources,
		ownership_checks,
		notified,
		handlers,
		run_next() {
			const source = sources.shift()!
			assert.equal(source.run(), false)
			return source
		},
		set_blacklist,
	}
}

function history(count: number) {
	return Array.from({ length: count }, (_, index) =>
		notification(index, 1000 + index),
	)
}

test("pruning starts above 75 stored notifications and trims the oldest to 50 in batches", async () => {
	const stored = history(80)
	const state = await notifications_fixture(stored)
	const first = state.run_next()
	assert.deepEqual([first.priority, first.delay], [200, 250])
	assert.deepEqual(
		stored.filter((item) => item.dismissed).map((item) => item.id),
		[0, 1, 2, 3, 4, 5, 6, 7],
	)

	while (state.sources.length) state.run_next()
	assert.equal(stored.filter((item) => !item.dismissed).length, 50)
	assert.ok(
		stored.filter((item) => item.dismissed).every((item) => item.id < 30),
	)
})

test("a foreign notification bus owner is reported after the ownership check", async (t) => {
	const warnings: string[] = []
	t.mock.method(console, "warn", (message: string) => warnings.push(message))
	const state = await notifications_fixture([], ":1.foreign")
	assert.equal(warnings.length, 0)

	state.ownership_checks[0]()
	await Promise.resolve()
	assert.match(
		warnings[0],
		/owned by :1\.foreign, not this shell \(:1\.shell\)/,
	)
})

test("a store at or below the trigger is left alone", async () => {
	const stored = history(75)
	const state = await notifications_fixture(stored)
	state.run_next()
	assert.equal(state.sources.length, 0)
	assert.equal(
		stored.some((item) => item.dismissed),
		false,
	)
})

test("transient notifications are never pruned or counted", async () => {
	const below_trigger = history(80)
	for (const item of below_trigger.slice(0, 10)) item.transient = true
	const first = await notifications_fixture(below_trigger)
	first.run_next()
	assert.equal(
		below_trigger.some((item) => item.dismissed),
		false,
	)

	const stored = history(90)
	for (const item of stored.slice(0, 10)) item.transient = true
	const state = await notifications_fixture(stored)
	while (state.sources.length) state.run_next()
	assert.deepEqual(
		stored.filter((item) => item.dismissed).map((item) => item.id),
		Array.from({ length: 30 }, (_, index) => index + 10),
	)
	assert.deepEqual(
		stored.filter((item) => !item.dismissed).map((item) => item.id),
		[
			...Array.from({ length: 10 }, (_, index) => index),
			...Array.from({ length: 50 }, (_, index) => index + 40),
		],
	)
})

test("a named notification can also be blocked by desktop entry", async () => {
	const { manager } = await notifications_fixture([])
	const item = notification(1, 1)
	item.get_desktop_entry = () => "Muted"
	assert.equal(manager.is_blacklisted(item), true)
})

test("store changes coalesce into one list notification", async () => {
	const stored = history(1)
	const state = await notifications_fixture(stored)
	const initial = state.manager.notifications
	assert.equal(state.manager.notifications, initial)

	stored[0] = notification(2, 1001)
	state.run_next()
	state.handlers.get("notified")!()
	state.handlers.get("resolved")!()
	const coalesce = state.sources.filter((source) => source.delay === 16)
	assert.equal(coalesce.length, 1)

	coalesce[0].run()
	assert.deepEqual(state.notified, ["notifications"])
	assert.deepEqual(state.manager.notifications, [stored[0]])
	assert.equal(state.manager.notifications, state.manager.notifications)
})

test("the list hides blacklisted apps, sorts newest first and caps at 50", async () => {
	const stored = [
		...history(60),
		notification(100, 5000, "Muted"),
		notification(101, 4000),
	]
	const state = await notifications_fixture(stored)
	const ids = state.manager.notifications.map((item) => item.id)
	assert.equal(ids.length, 50)
	assert.deepEqual(ids.slice(0, 3), [101, 59, 58])
	assert.equal(state.manager.is_blacklisted(stored[60]), true)

	state.set_blacklist([])
	assert.equal(state.manager.notifications[0].id, 100)
})
