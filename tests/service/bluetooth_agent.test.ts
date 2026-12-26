import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import { capture_log, gnim, on_shutdown, tick, Variant } from "../helpers.ts"

const agent_path = "/io/Astal/ags2shell/bluetooth/agent"

function reply(value: unknown) {
	return {
		n_children: () => (value as unknown[]).length,
		get_child_value: (index: number) => reply((value as unknown[])[index]),
		get_string: () => [String(value)],
		get_uint32: () => Number(value),
		get_boolean: () => Boolean(value),
		get_variant: () => reply(value),
	}
}

function device_path(address: string) {
	return `/org/bluez/hci0/dev_${address.replaceAll(":", "_")}`
}

type fixture_options = {
	no_bus?: boolean
	register_fails?: boolean
	default_fails?: boolean
	devices?: string[]
	paired?: string[]
}

async function bluetooth_agent_fixture(
	t: TestContext,
	options: fixture_options = {},
) {
	const devices = options.devices ?? ["AA:BB:CC:DD:EE:FF"]
	const paired = new Set(options.paired ?? [])
	const calls: string[][] = []
	const pair_calls: string[][] = []
	const timeouts: Array<[string, number]> = []
	const replies: unknown[] = []
	const shutdowns: (() => void)[] = []
	const errors: unknown[][] = []
	const unexported: number[] = []
	const unwatched: number[] = []
	let next_watch = 1
	let handler: ((...args: unknown[]) => void) | null = null
	let finish_pair: ((error: Error | null) => void) | null = null
	let appeared: (connection: object, name: string, owner: string) => void
	let vanished: (connection: object | null, name: string) => void

	const connection = {
		register_object: (path: string, info: string, callback) => {
			assert.equal(path, agent_path)
			assert.equal(info, "agent-info")
			handler = callback
			return 7
		},
		unregister_object: (id: number) => unexported.push(id),
		call: async (
			name: string,
			path: string,
			_iface,
			method: string,
			params,
			_reply,
			_flags,
			timeout_ms,
		) => {
			timeouts.push([method, timeout_ms])
			if (method === "Pair") {
				pair_calls.push([method, path])
				return new Promise((resolve, reject) => {
					finish_pair = (error) => {
						if (error) reject(error)
						else resolve(reply([]))
					}
				})
			}

			calls.push([method, path, name])
			if (method === "RegisterAgent" && options.register_fails)
				throw new Error("already registered")
			if (method === "RequestDefaultAgent" && options.default_fails)
				throw new Error("another agent is default")
			if (method === "GetManagedObjects")
				return reply([devices.map((address) => [device_path(address), []])])
			if (method === "Get") {
				const address = devices.find(
					(candidate) => device_path(candidate) === path,
				)
				return reply([paired.has(address ?? "")])
			}

			assert.ok(params instanceof Variant)
			return reply([])
		},
	}

	const startup_error = t.mock.method(console, "error", capture_log(errors))
	const agent = await load_module("service/bluetooth_agent.ts", {
		ags: gnim,
		"gi://Gio": {
			default: {
				BusNameWatcherFlags: { NONE: 0 },
				bus_unwatch_name: (id: number) => unwatched.push(id),
				bus_watch_name: (_bus, _name, _flags, start, stop) => {
					const id = next_watch++
					appeared = start
					vanished = stop
					queueMicrotask(() => {
						if (unwatched.includes(id)) return
						if (options.no_bus) stop(null, "org.bluez")
						else start(connection, "org.bluez", ":1.2")
					})
					return id
				},
				BusType: { SYSTEM: 1 },
				DBusCallFlags: { NONE: 0 },
				DBusNodeInfo: {
					new_for_xml: () => ({ interfaces: ["agent-info"] }),
				},
			},
		},
		"gi://GLib": { default: { Variant } },
		"$lib/app": { default: { connect: on_shutdown(shutdowns) } },
	}).finally(() => {
		startup_error.mock.restore()
	})
	return {
		replace() {
			vanished(connection, "org.bluez")
			appeared(connection, "org.bluez", ":1.3")
		},
		agent,
		calls,
		pair_calls,
		timeouts,
		replies,
		shutdowns,
		errors,
		unexported,
		unwatched,
		prompt: () => agent.agent_prompt_state.peek(),
		finish_pair: async (error: Error | null = null) => {
			assert.ok(finish_pair, "no pairing is in flight")
			finish_pair(error)
			await tick()
		},
		invoke: (method: string, args: unknown[] = []) => {
			assert.ok(handler, "the agent was never exported")
			replies.length = 0
			handler(null, "", "", "", method, reply(args), {
				return_value: (value: unknown) => replies.push(value),
				return_dbus_error: (name: string, message: string) =>
					replies.push([name, message]),
			})
			return replies[0]
		},
		quietly: async (run: () => void) => {
			const error_mock = t.mock.method(console, "error", capture_log(errors))
			try {
				run()
				await tick()
			} finally {
				error_mock.mock.restore()
			}
		},
	}
}

test("starting the agent exports it and asks BlueZ to make it the default", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	assert.deepEqual(fixture.agent.start_bluetooth_agent(), {
		ok: true,
		value: undefined,
	})

	await tick()
	assert.deepEqual(
		fixture.calls.map((call) => call[0]),
		["RegisterAgent", "RequestDefaultAgent"],
	)
	assert.deepEqual(fixture.agent.start_bluetooth_agent(), {
		ok: true,
		value: undefined,
	})
	assert.equal(fixture.calls.length, 2)
})

test("failing to become the default agent is logged and still starts", async (t) => {
	const fixture = await bluetooth_agent_fixture(t, { default_fails: true })
	await fixture.quietly(() => {
		assert.deepEqual(fixture.agent.start_bluetooth_agent(), {
			ok: true,
			value: undefined,
		})
	})
	assert.equal(
		fixture.errors[0][0],
		"bluetooth.agent: Failed to become the default agent",
	)
	assert.equal(String(fixture.errors[0][1]), "Error: another agent is default")
	assert.equal(fixture.invoke("Cancel"), null)
})

test("an unreachable bus is reported and releases the watch for a later start", async (t) => {
	const options = { no_bus: true }
	const fixture = await bluetooth_agent_fixture(t, options)
	await fixture.quietly(() => {
		assert.equal(fixture.agent.start_bluetooth_agent().ok, true)
		assert.deepEqual(fixture.unwatched, [])
		assert.deepEqual(fixture.errors, [])
	})
	assert.deepEqual(fixture.errors, [
		["bluetooth.agent: System bus unavailable"],
	])
	assert.deepEqual(fixture.unwatched, [1])
	assert.deepEqual(fixture.calls, [])
	assert.deepEqual(fixture.unexported, [])

	options.no_bus = false
	assert.equal(fixture.agent.start_bluetooth_agent().ok, true)
	await tick()
	assert.deepEqual(
		fixture.calls.map((call) => call[0]),
		["RegisterAgent", "RequestDefaultAgent"],
	)
	fixture.agent.stop_bluetooth_agent()
	assert.deepEqual(fixture.unwatched, [1, 2])
})

test("a rejected registration unexports the agent and reports why", async (t) => {
	const fixture = await bluetooth_agent_fixture(t, { register_fails: true })
	await fixture.quietly(() => fixture.agent.start_bluetooth_agent())
	assert.equal((await fixture.agent.pair_device("AA")).ok, false)
	assert.equal(String(fixture.errors[0][1]), "Error: already registered")
	assert.deepEqual(fixture.unexported, [7])
})

test("stopping the agent unregisters it and unexports the object", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	fixture.calls.length = 0
	fixture.agent.stop_bluetooth_agent()
	assert.deepEqual(
		fixture.calls.map((call) => call[0]),
		["UnregisterAgent"],
	)
	assert.deepEqual(fixture.unexported, [7])

	fixture.agent.stop_bluetooth_agent()
	assert.equal(fixture.calls.length, 1)
})

test("the agent stops on app shutdown", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()
	assert.equal(fixture.shutdowns.length, 1)
	fixture.shutdowns[0]()
	assert.deepEqual(fixture.unexported, [7])
})

test("services are authorized for paired devices and refused for strangers", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t, { paired: [address] })
	fixture.agent.start_bluetooth_agent()
	await tick()
	fixture.invoke("AuthorizeService", [device_path(address), "uuid"])
	await tick()
	assert.equal(fixture.replies[0], null)

	const stranger = await bluetooth_agent_fixture(t, {
		devices: ["11:22:33:44:55:66"],
	})
	stranger.agent.start_bluetooth_agent()
	await tick()
	stranger.invoke("AuthorizeService", [
		device_path("11:22:33:44:55:66"),
		"uuid",
	])
	await tick()
	assert.deepEqual(stranger.replies[0], [
		"org.bluez.Error.Rejected",
		"Device is not paired",
	])
})

test("authorization and prompts are refused unless the shell started the pairing", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	const rejected = [
		"org.bluez.Error.Rejected",
		"No pairing was started from the shell",
	]
	assert.deepEqual(
		fixture.invoke("RequestAuthorization", [device_path(address)]),
		rejected,
	)
	assert.deepEqual(
		fixture.invoke("RequestPinCode", [device_path(address)]),
		rejected,
	)
	assert.deepEqual(
		fixture.invoke("RequestPasskey", [device_path(address)]),
		rejected,
	)
	assert.deepEqual(
		fixture.invoke("RequestConfirmation", [device_path(address), 1234]),
		rejected,
	)
	assert.equal(fixture.prompt(), null)
})

test("pairing a device looks up its object path and calls Pair on it", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	const paired = fixture.agent.pair_device(address.toLowerCase())
	await tick()
	assert.deepEqual(fixture.pair_calls, [["Pair", device_path(address)]])
	assert.deepEqual(
		fixture.timeouts.map(([method, ms]) => [method, ms]),
		[
			["RegisterAgent", 5000],
			["RequestDefaultAgent", 5000],
			["GetManagedObjects", 5000],
			["Pair", 120000],
		],
	)
	assert.equal(
		fixture.invoke("RequestAuthorization", [device_path(address)]),
		null,
	)

	await fixture.finish_pair()
	assert.deepEqual(await paired, { ok: true, value: undefined })
})

test("a failed Pair resolves with the BlueZ error and drops the expectation", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	const paired = fixture.agent.pair_device(address)
	await tick()

	const failure = new Error("AuthenticationFailed")
	await fixture.finish_pair(failure)
	const result = await paired
	assert.equal(result.ok, false)
	assert.equal(result.err, failure)
	assert.deepEqual(
		fixture.invoke("RequestAuthorization", [device_path(address)]),
		["org.bluez.Error.Rejected", "No pairing was started from the shell"],
	)
})

test("pairing fails when the agent is not registered or BlueZ has no such device", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	const unregistered = await fixture.agent.pair_device("AA:BB:CC:DD:EE:FF")
	assert.equal(unregistered.ok, false)
	assert.equal(
		String(unregistered.err),
		"Error: Bluetooth agent is not registered",
	)

	fixture.agent.start_bluetooth_agent()
	await tick()
	const missing = await fixture.agent.pair_device("11:22:33:44:55:66")
	assert.equal(missing.ok, false)
	assert.equal(
		String(missing.err),
		"Error: No bluez device for 11:22:33:44:55:66",
	)
	assert.deepEqual(fixture.pair_calls, [])
})

test("a confirmation prompt is shown with a padded passkey and answered in place", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	void fixture.agent.pair_device(address)
	await tick()
	fixture.invoke("RequestConfirmation", [device_path(address), 42])
	assert.deepEqual(fixture.prompt(), {
		kind: "confirm",
		device: address,
		passkey: "000042",
	})
	assert.equal(fixture.replies.length, 0)

	fixture.agent.answer_prompt("")
	assert.equal(fixture.prompt(), null)
	assert.ok(fixture.replies[0] instanceof Variant)
	await fixture.finish_pair()
})

test("displayed passkeys and pin codes are shown and acknowledged", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	void fixture.agent.pair_device(address)
	await tick()
	fixture.invoke("DisplayPasskey", [device_path(address), 7, 0])
	assert.deepEqual(fixture.prompt(), {
		kind: "display",
		device: address,
		passkey: "000007",
	})
	assert.equal(fixture.replies.length, 0)
	fixture.agent.answer_prompt("")
	assert.deepEqual(fixture.replies, [new Variant("()", [])])
	assert.equal(fixture.prompt(), null)

	fixture.invoke("DisplayPinCode", [device_path(address), "4812"])
	assert.deepEqual(fixture.prompt(), {
		kind: "display",
		device: address,
		passkey: "4812",
	})
	assert.equal(fixture.replies.length, 0)
	fixture.agent.answer_prompt("")
	assert.deepEqual(fixture.replies, [new Variant("()", [])])
	assert.equal(fixture.prompt(), null)
	await fixture.finish_pair()
})

test("a requested passkey is returned as a number and nonsense is refused", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	void fixture.agent.pair_device(address)
	await tick()
	fixture.invoke("RequestPasskey", [device_path(address)])
	assert.deepEqual(fixture.prompt(), { kind: "passkey", device: address })

	fixture.agent.answer_prompt("123456")
	assert.deepEqual(fixture.replies[0], new Variant("(u)", [123456]))

	fixture.invoke("RequestPasskey", [device_path(address)])
	fixture.agent.answer_prompt("not a passkey")
	assert.deepEqual(fixture.replies[0], [
		"org.bluez.Error.Rejected",
		"Dismissed by the user",
	])
	await fixture.finish_pair()
})

test("a requested pin code is returned as text", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	void fixture.agent.pair_device(address)
	await tick()
	fixture.invoke("RequestPinCode", [device_path(address)])
	assert.deepEqual(fixture.prompt(), { kind: "pin", device: address })

	fixture.agent.answer_prompt("0000")
	assert.deepEqual(fixture.replies[0], new Variant("(s)", ["0000"]))
	await fixture.finish_pair()
})

test("dismissing a prompt rejects the pending question and stops auto-accepting", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	void fixture.agent.pair_device(address)
	await tick()
	fixture.invoke("RequestPinCode", [device_path(address)])
	fixture.agent.dismiss_prompt()
	assert.equal(fixture.prompt(), null)
	assert.deepEqual(fixture.replies[0], [
		"org.bluez.Error.Rejected",
		"Dismissed by the user",
	])
	assert.deepEqual(
		fixture.invoke("RequestAuthorization", [device_path(address)]),
		["org.bluez.Error.Rejected", "No pairing was started from the shell"],
	)

	fixture.agent.dismiss_prompt()
	assert.equal(fixture.prompt(), null)
	await fixture.finish_pair()
})

test("Cancel and Release clear the prompt and the pairing expectation", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	for (const method of ["Cancel", "Release"]) {
		const fixture = await bluetooth_agent_fixture(t)
		fixture.agent.start_bluetooth_agent()
		await tick()

		void fixture.agent.pair_device(address)
		await tick()
		fixture.invoke("RequestPinCode", [device_path(address)])
		fixture.invoke(method)
		assert.deepEqual(fixture.replies, [
			["org.bluez.Error.Rejected", "Dismissed by the user"],
			null,
		])
		assert.equal(fixture.prompt(), null)
		assert.deepEqual(
			fixture.invoke("RequestAuthorization", [device_path(address)]),
			["org.bluez.Error.Rejected", "No pairing was started from the shell"],
		)
		await fixture.finish_pair()
	}
})

test("a second prompt replaces the first and rejects it", async (t) => {
	const address = "AA:BB:CC:DD:EE:FF"
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()

	void fixture.agent.pair_device(address)
	await tick()
	fixture.invoke("RequestPinCode", [device_path(address)])
	fixture.invoke("RequestPasskey", [device_path(address)])
	assert.deepEqual(fixture.replies, [
		["org.bluez.Error.Rejected", "Dismissed by the user"],
	])
	assert.deepEqual(fixture.prompt(), { kind: "passkey", device: address })
	await fixture.finish_pair()
})

test("an unknown agent method is refused", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()
	assert.deepEqual(
		fixture.invoke("RequestUnknown", ["/org/bluez/hci0/dev_AA"]),
		["org.bluez.Error.Rejected", "Unsupported agent method: RequestUnknown"],
	)
})

test("pairing reserves discovery and terminal failure clears an unanswered prompt", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await tick()
	const address = "AA:BB:CC:DD:EE:FF"
	const first = fixture.agent.pair_device(address)
	assert.equal((await fixture.agent.pair_device(address)).ok, false)

	await tick()
	fixture.invoke("RequestPasskey", [device_path(address)])
	for (const value of ["123x", "1000000"]) {
		fixture.agent.answer_prompt(value)
		assert.deepEqual(fixture.replies[0], [
			"org.bluez.Error.Rejected",
			"Dismissed by the user",
		])
		fixture.invoke("RequestPasskey", [device_path(address)])
	}
	await fixture.finish_pair(new Error("timeout"))
	assert.equal((await first).ok, false)
	assert.equal(fixture.prompt(), null)
})

test("a replacement BlueZ owner registers a new agent", async (t) => {
	const fixture = await bluetooth_agent_fixture(t)
	fixture.agent.start_bluetooth_agent()
	await Promise.resolve()
	await fixture.quietly(fixture.replace)
	assert.deepEqual(fixture.errors, [])
	assert.deepEqual(fixture.unwatched, [])
	assert.deepEqual(fixture.unexported, [7])
	assert.deepEqual(
		fixture.calls.map(([method, , owner]) => [method, owner]),
		[
			["RegisterAgent", ":1.2"],
			["RegisterAgent", ":1.3"],
			["RequestDefaultAgent", ":1.3"],
		],
	)
})
