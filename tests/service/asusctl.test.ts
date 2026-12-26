import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import {
	create_jsx,
	emitter,
	gnim,
	mount,
	nodes,
	tick,
	with_hyprland_command,
	gobject_stub,
} from "../helpers.ts"

const monitor_configuration = await load_module(
	"service/monitor_configuration.ts",
)

function rule(mode: string) {
	return `eval hl.monitor({ output = "eDP-1", mode = "${mode}", position = "0x0", scale = 1, transform = 0, mirror = "none" })`
}

function edp_panel() {
	return {
		name: "eDP-1",
		disabled: false,
		width: 1920,
		height: 1080,
		x: 0,
		y: 0,
		scale: 1,
		transform: 0,
		refreshRate: 60,
		availableModes: ["1920x1080@60", "1920x1080@120"],
	}
}

type run = (args: string[]) => Promise<result.result<string>>

async function asusctl_fixture({
	run,
	programs = ["asusctl"],
	reply = "ok",
}: {
	run: run
	programs?: string[]
	reply?: string
}) {
	const messages: string[] = []
	const notifications: string[] = []
	const handlers = new Map()
	const option_subscriptions: (() => void)[] = []

	function option(value: number) {
		const [current, set] = gnim.createState(value)
		return {
			peek: () => current.peek(),
			set,
			subscribe: (callback: () => void) => current.subscribe(callback),
		}
	}

	const asus = { ac_hz: option(120), bat_hz: option(60) }
	const imports = {
		"ags/gobject": gobject_stub((name) => notifications.push(name)),
		"$lib/hyprland": with_hyprland_command({
			hyprland: {
				connect: (name, callback) => {
					handlers.set(name, callback)
					return handlers.size
				},
				message_async: async (command) => {
					messages.push(command)
					return reply
				},
			},
		}),
		"$shell/options": { default: { asus } },
		"$lib/option_schema": {
			subscribe_options: (nodes: (typeof asus)[], callback: () => void) => {
				option_subscriptions.push(callback)
				const disposers: (() => void)[] = []
				for (const node of nodes)
					for (const opt of Object.values(node))
						disposers.push(opt.subscribe(callback))
				return () => disposers.forEach((dispose) => dispose())
			},
		},
		"./monitor_configuration": monitor_configuration,
		"$lib/subprocess": {
			has_program: (name: string) => programs.includes(name),
			run_command: run,
		},
	}

	const { asusctl: service } = await load_module("service/asusctl.ts", imports)
	await tick()
	const signals = emitter()
	service.connect = signals.connect.bind(signals)
	service.disconnect = signals.disconnect.bind(signals)
	const notify = service.notify.bind(service)
	service.notify = (name: string) => {
		notify(name)
		signals.emit(`notify::${name}`)
	}
	return {
		service,
		messages,
		notifications,
		handlers,
		option_subscriptions,
		asus,
	}
}

function profile_reader(
	profile = "Balanced",
	monitors: () => unknown = () => [edp_panel()],
): run {
	return async (args) => {
		if (args[0] === "hyprctl") return result.ok(JSON.stringify(monitors()))
		if (args[2] === "set") return result.ok("")
		return result.ok(`Active profile: ${profile}`)
	}
}

test("opening Quick Settings observes profile without applying panel policy; manual profile does", async (t) => {
	const commands: string[][] = []
	let profile = "Balanced"
	const panel = edp_panel()
	const { service, messages, handlers, asus } = await asusctl_fixture({
		run: async (args) => {
			commands.push(args)
			if (args[0] === "hyprctl") return result.ok(JSON.stringify([panel]))
			if (args[2] === "set") {
				profile = args[3]
				return result.ok("")
			}
			return result.ok(`Active profile: ${profile}`)
		},
	})
	assert.deepEqual(messages, [rule("1920x1080@120")])

	messages.length = 0
	commands.length = 0
	profile = "Quiet"
	let on_toggle
	const noop = () => {}
	const ui = create_jsx()
	const [inhibited, set_inhibited] = gnim.createState(false)
	const launched: string[][] = []
	let sleep_toggles = 0

	const widget_imports = {
		"$lib/app": { default: { connect: noop } },
		"ags/gtk4": {
			Gtk: { Orientation: { VERTICAL: 1 }, Separator: "separator" },
		},
		"ags/gtk4/jsx-runtime": ui,
		ags: { ...gnim },
		"gi://AstalPowerProfiles": { default: {} },
		"gi://Gio": {
			default: {
				BusType: { SYSTEM: 0 },
				BusNameWatcherFlags: { NONE: 0 },
				bus_watch_name: () => 1,
				bus_unwatch_name: noop,
			},
		},
		"widget/Bar/components/QuickSettings/components/SubmenuControls": {
			ToggleButton: (props) => ui.jsx("toggle", props),
			Menu: ({ header_child, children, ...props }) =>
				ui.jsx("menu", { ...props, children: [header_child, children] }),
			SettingsRow: (props) => ui.jsx("settings-row", props),
		},
		"widget/shared/Placeholder": {
			Placeholder: (props) => ui.jsx("placeholder", props),
		},
		"$lib/icons": {
			default: {
				missing: "missing",
				asusctl: {
					profile: {
						Balanced: "balanced",
						Quiet: "quiet",
						Performance: "performance",
					},
					mode: {},
				},
				sleep_inhibit: { on: "sleep-on", off: "sleep-off" },
			},
		},
		"$lib/app_launch": {
			launch_program: async (argv: string[]) => {
				launched.push(argv)
				return result.ok(undefined)
			},
		},
		"$lib/notification_daemon": { notify_missing_programs: () => true },
		"$lib/subprocess": { has_program: (name: string) => name === "asusctl" },
		"$service/asusctl": { asusctl: service },
		"$service/sleep_inhibitor": {
			sleep_inhibitor: {
				inhibited,
				toggle: () => {
					sleep_toggles++
					set_inhibited((value) => !value)
				},
			},
		},
		"$lib/windowing": {
			on_window_toggle: (_name, callback) => {
				on_toggle = callback
				return noop
			},
		},
	}

	const { PowerProfiles } = await load_module(
		"widget/Bar/components/QuickSettings/components/PowerProfiles.tsx",
		widget_imports,
	)
	const rendered = mount(() => PowerProfiles.Selector())
	t.after(rendered.dispose)
	const menu = nodes(rendered.tree, "menu")[0]
	assert.equal(menu.props.name, "profile-selector")
	const buttons = nodes(menu, "button")
	const profile_buttons = buttons.filter(
		(button) => nodes(button, "label").length,
	)
	assert.deepEqual(
		profile_buttons.map((button) => nodes(button, "label")[0].props.label),
		["Performance", "Balanced", "Quiet"],
	)
	const sleep_button = nodes(menu, "centerbox")[0].end
	assert.ok(sleep_button)
	sleep_button.emit("clicked")
	assert.equal(sleep_toggles, 1)
	assert.equal(sleep_button.class, "active")
	assert.equal(sleep_button.tooltipText, "Sleep inhibited")

	nodes(menu, "settings-row")[0].props.on_clicked()
	await tick()
	assert.deepEqual(launched, [["rog-control-center"]])
	on_toggle(true)
	await tick()
	assert.equal(service.profile, "Quiet")
	assert.deepEqual(commands, [["asusctl", "profile", "get"]])
	assert.deepEqual(messages, [])

	for (const signal of [
		"monitor-added",
		"monitor-removed",
		"config-reloaded",
	]) {
		handlers.get(signal)()
		await tick()
		assert.deepEqual(messages, [], signal)
	}

	panel.availableModes = ["1920x1080@60", "1920x1080@144"]
	handlers.get("monitor-added")()
	await tick()
	assert.deepEqual(service.refresh_rates, [60, 144])
	assert.equal(asus.ac_hz.peek(), 120)
	assert.deepEqual(messages, [])

	panel.availableModes = ["1920x1080@60", "1920x1080@120"]
	assert.equal((await service.set_profile("Performance")).ok, true)
	assert.deepEqual(messages, [rule("1920x1080@120")])

	panel.refreshRate = 120
	profile_buttons[2].emit("clicked")
	await tick()
	assert.equal(service.profile, "Quiet")
	assert.deepEqual(messages, [rule("1920x1080@120"), rule("1920x1080@60")])
})

test("explicit policy refresh applies the current panel without changing ordinary refresh", async () => {
	const panel = edp_panel()
	const { service, messages } = await asusctl_fixture({
		run: profile_reader("Balanced", () => [panel]),
	})
	messages.length = 0
	panel.refreshRate = 60
	assert.equal((await service.refresh()).ok, true)
	assert.deepEqual(messages, [])
	assert.equal((await service.refresh({ apply_policy: true })).ok, true)
	assert.deepEqual(messages, [rule("1920x1080@120")])
})

for (const order of ["observer first", "manual first", "observer removed"])
	test(`deferred ${order} monitor query preserves explicit policy and newest metadata`, async () => {
		const requests: ((value: result.result<string>) => void)[] = []
		const panel = edp_panel()
		let deferred = false
		const { service, messages, notifications, handlers, asus } =
			await asusctl_fixture({
				run: async (args) => {
					if (args[0] === "asusctl")
						return result.ok(
							args[2] === "set" ? "" : "Active profile: Balanced",
						)
					if (!deferred) return result.ok(JSON.stringify([panel]))
					return new Promise((resolve) => requests.push(resolve))
				},
			})

		messages.length = 0
		notifications.length = 0
		deferred = true
		const manual = service.set_profile("Performance")
		await tick()
		handlers.get("monitor-added")()
		assert.equal(requests.length, 2)

		const manual_panel = {
			...panel,
			availableModes: ["1920x1080@60", "1920x1080@120"],
		}
		const observed_panel = {
			...panel,
			availableModes: ["1920x1080@60", "1920x1080@144"],
		}

		if (order !== "manual first") {
			requests[1](
				result.ok(
					JSON.stringify(order === "observer removed" ? [] : [observed_panel]),
				),
			)
			await tick()
			requests[0](result.ok(JSON.stringify([manual_panel])))
		} else {
			requests[0](result.ok(JSON.stringify([manual_panel])))
			await tick()
			requests[1](result.ok(JSON.stringify([observed_panel])))
		}
		await manual
		await tick()
		assert.deepEqual(
			service.refresh_rates,
			order === "observer removed" ? [] : [60, 144],
		)
		assert.equal(
			notifications.filter((name) => name === "refresh-rates").length,
			1,
		)

		let expected: string[] = []
		if (order === "observer first") expected = [rule("1920x1080@144")]
		if (order === "manual first") expected = [rule("1920x1080@120")]
		assert.deepEqual(messages, expected)
		if (order === "manual first") {
			messages.length = 0
			asus.ac_hz.set(60)
			asus.ac_hz.set(120)
			assert.equal(requests.length, 4)

			requests[3](result.ok(JSON.stringify([panel])))
			await tick()
			requests[2](result.ok(JSON.stringify([panel])))
			await tick()
			assert.deepEqual(messages, [rule("1920x1080@120")])
		}
	})

function error_log(t) {
	const spy = t.mock.method(console, "error", () => {})
	return () => spy.mock.calls.map((call) => call.arguments)
}

test("monitor read and parse failures are logged and keep the last observation", async (t) => {
	const errors = error_log(t)
	const failure = new Error("hyprctl failed")
	let output: result.result<string> = result.ok(JSON.stringify([edp_panel()]))
	const { service, messages, handlers, asus } = await asusctl_fixture({
		run: async (args) => {
			if (args[0] === "hyprctl") return output
			return result.ok("Active profile: Balanced")
		},
	})

	messages.length = 0
	output = result.err(failure)
	asus.ac_hz.set(60)
	await tick()
	assert.deepEqual(errors(), [
		["asusctl.update_monitor_configuration: Failed to read monitors", failure],
	])

	output = result.ok("{broken")
	asus.ac_hz.set(120)
	await tick()
	assert.equal(errors().length, 2)
	assert.equal(
		errors()[1][0],
		"asusctl.update_monitor_configuration: Failed to parse monitors",
	)
	assert.ok(errors()[1][1] instanceof SyntaxError)

	output = result.ok(JSON.stringify({ name: "eDP-1" }))
	handlers.get("monitor-added")()
	asus.ac_hz.set(60)
	await tick()
	assert.equal(errors().length, 2)
	assert.deepEqual(service.refresh_rates, [60, 120])
	assert.deepEqual(messages, [])
})

test("a superseded observer drops its failed read silently", async (t) => {
	const errors = error_log(t)
	const requests: ((value: result.result<string>) => void)[] = []
	let deferred = false
	const { handlers } = await asusctl_fixture({
		run: async (args) => {
			if (args[0] === "asusctl") return result.ok("Active profile: Balanced")
			if (!deferred) return result.ok(JSON.stringify([edp_panel()]))
			return new Promise((resolve) => requests.push(resolve))
		},
	})

	deferred = true
	handlers.get("monitor-added")()
	handlers.get("monitor-removed")()
	requests[0](result.err("stale"))
	await tick()
	assert.deepEqual(errors(), [])

	const failure = new Error("current")
	requests[1](result.err(failure))
	await tick()
	assert.deepEqual(errors(), [
		["asusctl.update_monitor_configuration: Failed to read monitors", failure],
	])
})

test("a failed profile read marks the service unavailable and skips policy", async (t) => {
	const errors = error_log(t)
	const failure = new Error("asusd down")
	const { service, messages, notifications } = await asusctl_fixture({
		run: async (args) => {
			if (args[0] === "asusctl") return result.err(failure)
			return result.ok(JSON.stringify([edp_panel()]))
		},
	})
	assert.equal(service.available, false)
	assert.deepEqual(errors(), [["asusctl.initialize:", failure]])
	assert.deepEqual(messages, [])
	assert.deepEqual(notifications, [])
})

test("an unknown active profile is rejected with the parsed value", async (t) => {
	const errors = error_log(t)
	const { service } = await asusctl_fixture({ run: profile_reader("Turbo") })
	assert.equal(service.available, false)
	assert.equal(errors()[0][0], "asusctl.initialize:")
	assert.equal(errors()[0][1].message, "Unexpected profile value: Turbo")
	const refreshed = await service.refresh()
	assert.equal(refreshed.ok, false)
})

test("a refresh that overtakes startup still applies the startup policy", async () => {
	const release: (() => void)[] = []
	const reader = profile_reader("Quiet", () => [
		{ ...edp_panel(), refreshRate: 120 },
	])
	const { service, messages } = await asusctl_fixture({
		programs: ["asusctl", "supergfxctl"],
		run: async (args) => {
			if (args[0] !== "supergfxctl") return reader(args)

			await new Promise<void>((resolve) => release.push(resolve))
			return result.ok("Hybrid")
		},
	})
	assert.equal(release.length, 1)

	const overtaking = service.refresh()
	await tick()
	assert.equal(release.length, 2)

	for (const finish of release) finish()
	await overtaking
	await tick()
	assert.deepEqual(messages, [rule("1920x1080@60")])

	const later = service.refresh()
	await tick()
	release[2]()
	await later
	assert.equal(messages.length, 1)
})

test("the last rejected profile change retries pending startup policy once", async () => {
	const failure = new Error("permission denied")
	const release: (() => void)[] = []
	let reads = 0
	const panel = { ...edp_panel(), refreshRate: 120 }
	const { service, messages } = await asusctl_fixture({
		programs: ["asusctl", "supergfxctl"],
		run: async (args) => {
			if (args[0] === "hyprctl") return result.ok(JSON.stringify([panel]))
			if (args[2] === "set") return result.err(failure)
			if (args[2] === "get") {
				reads++
				return result.ok(`Active profile: ${reads < 3 ? "Balanced" : "Quiet"}`)
			}
			if (reads < 3) await new Promise<void>((resolve) => release.push(resolve))
			return result.ok("Hybrid")
		},
	})
	const opening = service.refresh()
	await tick()
	assert.equal(release.length, 2)
	const changes = await Promise.all([
		service.set_profile("Performance"),
		service.set_profile("Balanced"),
	])
	assert.deepEqual(changes, [result.err(failure), result.err(failure)])
	for (const finish of release) finish()
	await opening
	await tick()
	assert.equal(reads, 3)
	assert.equal(service.profile, "Quiet")
	assert.deepEqual(service.refresh_rates, [60, 120])
	assert.deepEqual(messages, [rule("1920x1080@60")])
	assert.deepEqual(await service.set_profile("Balanced"), result.err(failure))
	await tick()
	assert.equal(reads, 3)
	assert.equal(messages.length, 1)
})

test("refresh reads the graphics mode when supergfxctl exists", async (t) => {
	const errors = error_log(t)
	let mode: result.result<string> = result.ok("Integrated\n")
	const reader = profile_reader("Quiet")
	const { service, notifications } = await asusctl_fixture({
		programs: ["asusctl", "supergfxctl"],
		run: async (args) => {
			if (args[0] === "supergfxctl") return mode
			return reader(args)
		},
	})
	assert.equal(service.mode, "Integrated")
	assert.equal(service.profile, "Quiet")
	assert.deepEqual(
		notifications.filter((name) => name !== "refresh-rates"),
		["available", "profile", "mode"],
	)

	const failure = new Error("no supergfxd")
	mode = result.err(failure)
	assert.equal((await service.refresh()).ok, true)

	mode = result.ok("Dedicated")
	assert.equal((await service.refresh()).ok, true)
	assert.equal(service.mode, "Integrated")
	assert.deepEqual(errors()[0], [
		"asusctl.initialize: Failed to read mode",
		failure,
	])
	assert.equal(errors()[1][0], "asusctl.initialize: Failed to parse mode")
	assert.equal(errors()[1][1].message, "Unexpected mode value: Dedicated")
})

test("selecting a profile rejects unknown profiles and reports a failed write", async () => {
	const failure = new Error("permission denied")
	let fail_write = true
	const reader = profile_reader("Balanced", () => [
		{ ...edp_panel(), refreshRate: 120 },
	])
	const { service, messages, notifications } = await asusctl_fixture({
		run: async (args) => {
			if (args[2] === "set" && fail_write) return result.err(failure)
			return reader(args)
		},
	})
	assert.deepEqual(messages, [])

	notifications.length = 0
	const unknown = await service.set_profile("Turbo")
	assert.equal(unknown.ok, false)
	assert.equal(unknown.err.message, "Unexpected profile value: Turbo")

	const failed = await service.set_profile("Quiet")
	assert.deepEqual(failed, result.err(failure))
	assert.equal(service.profile, "Balanced")
	assert.deepEqual(notifications, [])

	fail_write = false
	assert.deepEqual(await service.set_profile("Quiet"), result.ok(undefined))
	assert.equal(service.profile, "Quiet")
	assert.deepEqual(messages, [rule("1920x1080@60")])
})

test("policy snaps stored rates to the nearest available mode and Quiet uses battery", async () => {
	const panel = edp_panel()
	panel.refreshRate = 120
	panel.availableModes = [
		"1920x1080@59.94",
		"1920x1080@165",
		"1920x1080@0",
		"1280x720@60",
	]
	const { service, messages, asus } = await asusctl_fixture({
		run: profile_reader("Quiet", () => [panel]),
	})
	assert.deepEqual(service.refresh_rates, [60, 165])
	assert.equal(asus.ac_hz.peek(), 165)
	assert.equal(asus.bat_hz.peek(), 60)
	assert.deepEqual(messages, [rule("1920x1080@59.94")])
})

test("a disabled internal panel lists its rates but applies nothing", async () => {
	const panel = { ...edp_panel(), disabled: true, refreshRate: 60 }
	const { service, messages, asus } = await asusctl_fixture({
		run: profile_reader("Balanced", () => [panel]),
	})
	assert.deepEqual(service.refresh_rates, [60, 120])
	assert.deepEqual(messages, [])

	asus.ac_hz.set(60)
	await tick()
	assert.deepEqual(messages, [])
	assert.equal(asus.ac_hz.peek(), 60)
	assert.equal(asus.bat_hz.peek(), 60)
})

test("a missing or malformed internal panel applies nothing and lists no rates", async () => {
	for (const monitors of [
		[{ ...edp_panel(), name: "DP-1" }],
		[{ ...edp_panel(), scale: 0 }],
		[{ ...edp_panel(), transform: 0.5 }],
		[{ ...edp_panel(), disabled: undefined }],
		[{ ...edp_panel(), availableModes: [60] }],
		[{ ...edp_panel(), availableModes: undefined }],
	]) {
		const { service, messages, asus } = await asusctl_fixture({
			run: profile_reader("Balanced", () => monitors),
		})
		assert.deepEqual(service.refresh_rates, [])
		assert.deepEqual(messages, [])
		assert.equal(asus.ac_hz.peek(), 120)
	}
})

test("a panel already at the target rate is left alone", async () => {
	const panel = { ...edp_panel(), refreshRate: 120.04 }
	const { messages } = await asusctl_fixture({
		run: profile_reader("Balanced", () => [panel]),
	})
	assert.deepEqual(messages, [])
})

test("a rejected refresh rate rule is logged", async (t) => {
	const errors = error_log(t)
	const { messages } = await asusctl_fixture({
		run: profile_reader(),
		reply: "error",
	})
	assert.deepEqual(messages, [rule("1920x1080@120")])
	assert.equal(errors()[0][0], "asusctl.monitor: Failed to apply refresh rate")
})

test("without asusctl the service stays idle and refuses work", async () => {
	const commands: string[][] = []
	const { service, handlers, option_subscriptions } = await asusctl_fixture({
		programs: [],
		run: async (args) => {
			commands.push(args)
			return result.ok("")
		},
	})
	assert.equal(handlers.size, 0)
	assert.equal(option_subscriptions.length, 0)
	assert.equal((await service.refresh()).err.message, "asusctl is unavailable")
	assert.equal(
		(await service.set_profile("Quiet")).err.message,
		"asusctl is unavailable",
	)
	assert.deepEqual(commands, [])
})

test("a refresh that started before a profile change cannot revert it", async () => {
	const reads: ((value: result.result<string>) => void)[] = []
	let deferred = false
	const reader = profile_reader()
	const { service } = await asusctl_fixture({
		run: async (args) => {
			if (deferred && args[2] === "get")
				return new Promise((resolve) => reads.push(resolve))
			return reader(args)
		},
	})

	deferred = true
	const refreshed = service.refresh()
	await tick()
	assert.equal((await service.set_profile("Quiet")).ok, true)

	reads[0](result.ok("Active profile: Balanced"))
	assert.equal((await refreshed).ok, true)
	assert.equal(service.profile, "Quiet")
})

test("a stale profile failure cannot disable a recovered panel", async (t) => {
	error_log(t)
	let release
	let reads = 0
	const { service, messages } = await asusctl_fixture({
		run: async (args) => {
			if (args[0] === "hyprctl") return result.ok(JSON.stringify([edp_panel()]))
			reads++
			if (reads === 1) return result.err("offline")
			if (reads === 2)
				return new Promise((resolve) => {
					release = resolve
				})
			return result.ok("Active profile: Balanced")
		},
	})

	const earlier = service.refresh()
	await tick()
	await service.refresh()
	release(result.err("stale"))
	await earlier
	assert.equal(service.available, true)
	assert.deepEqual(service.refresh_rates, [60, 120])
	assert.deepEqual(messages, [])
})

test("panel policy resolves numeric mirror IDs and rejects malformed mirrors", async () => {
	const { messages } = await asusctl_fixture({
		run: profile_reader("Balanced", () => [
			{ ...edp_panel(), mirrorOf: "3" },
			{ ...edp_panel(), name: "DP-1", id: 3 },
		]),
	})
	assert.match(messages[0], /mirror = "DP-1"/)
	assert.equal(
		monitor_configuration.is_monitor_settings({ ...edp_panel(), mirrorOf: 3 }),
		false,
	)
})
