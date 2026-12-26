import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { gnim } from "../helpers.ts"
import { load_module } from "../load_module.ts"

type fixture_options = {
	call_fails?: boolean
	finish_fails?: boolean
	no_fd?: boolean
	close_fails?: boolean
}

async function sleep_inhibitor_fixture(
	t: TestContext,
	options: fixture_options = {},
) {
	const calls: unknown[][] = []
	const callbacks: ((connection: unknown, response: unknown) => void)[] = []
	const closed: number[] = []
	const errors: unknown[][] = []
	let shutdown = () => {}

	const connection = {
		call_with_unix_fd_list_finish: (response) => {
			if (options.finish_fails) throw new Error("denied")
			return [
				{ deep_unpack: () => [0] },
				{ steal_fds: () => (options.no_fd ? [] : [response]) },
			]
		},
	}

	const imports = {
		ags: { ...gnim },
		"gi://Gio": {
			default: {
				DBus: {
					system: {
						call_with_unix_fd_list: (...args) => {
							if (options.call_fails) throw new Error("no bus")

							calls.push(args.slice(0, 4))
							callbacks.push(args.at(-1))
						},
					},
				},
				DBusCallFlags: { NONE: 0 },
			},
		},
		"gi://GioUnix": {
			default: {
				InputStream: class {
					fd: number
					close_fd: boolean

					constructor({ fd, close_fd }: { fd: number; close_fd: boolean }) {
						this.fd = fd
						this.close_fd = close_fd
					}

					close() {
						if (options.close_fails) throw new Error("busy")
						if (this.close_fd) closed.push(this.fd)
					}
				},
			},
		},
		"gi://GLib": {
			default: { Variant: class {}, VariantType: class {} },
		},
		"$lib/app": {
			default: {
				connect: (signal: string, callback: () => void) => {
					assert.equal(signal, "shutdown")
					shutdown = callback
				},
			},
		},
		"$lib/env": { default: { app_name: "ags2-shell" } },
	}

	const startup_error = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	const { sleep_inhibitor } = await load_module(
		"service/sleep_inhibitor.ts",
		imports,
	).finally(() => {
		startup_error.mock.restore()
	})

	function quietly(run: () => void) {
		const error_mock = t.mock.method(console, "error", (...args) =>
			errors.push(args),
		)
		try {
			run()
		} finally {
			error_mock.mock.restore()
		}
	}
	return {
		toggle: () => quietly(sleep_inhibitor.toggle),
		inhibited: () => sleep_inhibitor.inhibited(),
		respond: (fd: number) => quietly(() => callbacks.shift()!(connection, fd)),
		shutdown: () => quietly(shutdown),
		calls,
		closed,
		errors,
	}
}

test("toggling takes a logind lock and toggling again closes it", async (t) => {
	const state = await sleep_inhibitor_fixture(t)
	state.toggle()
	assert.deepEqual(state.calls, [
		[
			"org.freedesktop.login1",
			"/org/freedesktop/login1",
			"org.freedesktop.login1.Manager",
			"Inhibit",
		],
	])
	assert.equal(state.inhibited(), false)

	state.toggle()
	assert.equal(state.calls.length, 1)

	state.respond(7)
	assert.equal(state.inhibited(), true)

	state.toggle()
	assert.equal(state.inhibited(), false)
	assert.deepEqual(state.closed, [7])
	assert.deepEqual(state.errors, [])
})

test("a failed logind call is logged and a later toggle retries", async (t) => {
	const state = await sleep_inhibitor_fixture(t, { call_fails: true })
	state.toggle()
	assert.equal(state.errors.length, 1)
	assert.equal(
		state.errors[0][0],
		"sleep_inhibitor.acquire: Failed to call logind",
	)
	assert.equal((state.errors[0][1] as Error).message, "no bus")

	state.toggle()
	assert.equal(state.errors.length, 2)
	assert.equal(state.inhibited(), false)
})

test("a refused inhibit is logged, leaves sleep allowed and can be retried", async (t) => {
	const state = await sleep_inhibitor_fixture(t, { finish_fails: true })
	state.toggle()
	state.respond(3)
	assert.equal(state.inhibited(), false)
	assert.equal(state.errors.length, 1)
	assert.equal(
		state.errors[0][0],
		"sleep_inhibitor.acquire: Failed to inhibit sleep",
	)
	assert.equal((state.errors[0][1] as Error).message, "denied")

	state.toggle()
	assert.equal(state.calls.length, 2)
})

test("a reply without a descriptor is reported as a missing lock", async (t) => {
	const state = await sleep_inhibitor_fixture(t, { no_fd: true })
	state.toggle()
	state.respond(3)
	assert.equal(state.inhibited(), false)
	assert.equal((state.errors[0][1] as Error).message, "logind returned no lock")
})

test("a lock that fails to close still clears the inhibited state", async (t) => {
	const state = await sleep_inhibitor_fixture(t, { close_fails: true })
	state.toggle()
	state.respond(5)
	state.toggle()
	assert.equal(state.inhibited(), false)
	assert.equal(
		state.errors[0][0],
		"sleep_inhibitor.release: Failed to close inhibitor lock",
	)

	state.toggle()
	assert.equal(state.calls.length, 2)
})

test("shell shutdown releases a held lock", async (t) => {
	const state = await sleep_inhibitor_fixture(t)
	state.toggle()
	state.respond(9)
	state.shutdown()
	assert.equal(state.inhibited(), false)
	assert.deepEqual(state.closed, [9])
})
