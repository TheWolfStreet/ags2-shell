import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import * as icons from "../../lib/icons.ts"
import {
	gnim,
	emitter,
	mount,
	create_jsx,
	load_hyprland,
	make,
	nodes,
	tick,
} from "../helpers.ts"

const monitor_configuration = await load_module(
	"service/monitor_configuration.ts",
)

function monitor(name: string, fields: Record<string, unknown> = {}) {
	return {
		name,
		model: name === "eDP-1" ? "Panel" : "External",
		disabled: false,
		mirrorOf: "none",
		width: 1920,
		height: 1080,
		refreshRate: 60,
		x: 0,
		y: 0,
		scale: 1,
		transform: 0,
		...fields,
	}
}

async function display_mirroring_fixture(
	t: TestContext,
	{
		monitors = [monitor("eDP-1"), monitor("DP-1", { x: 1920 })],
		focused = "eDP-1",
		opened = "mirror-selector",
		scale = 100,
	}: {
		monitors?: Record<string, unknown>[]
		focused?: string
		opened?: string
		scale?: number
	} = {},
) {
	const state = {
		monitors: monitors as unknown,
		read: async () => JSON.stringify(state.monitors),
		reply: "ok",
		write: async (_command: string) => state.reply,
		focused,
	}

	const reads: string[] = []
	const messages: string[] = []
	const errors: unknown[][] = []
	const handlers = new Map<string, () => void>()
	const signals = new Map<number, string>()
	let serial = 0
	const delays: number[] = []
	const [opened_menu, set_opened_menu] = gnim.createState(opened)
	const [scale_option] = gnim.createState(scale)
	const jsx_runtime = create_jsx((type, props) =>
		Object.assign(emitter(), make(type, props)),
	)
	const imports = {
		"ags/gtk4": {
			Gtk: {
				Orientation: { VERTICAL: 1 },
				Align: { CENTER: 3 },
				PolicyType: { NEVER: 2 },
				ScrolledWindow: "scroll",
			},
		},
		"ags/gtk4/jsx-runtime": jsx_runtime,
		"$lib/time": {
			timeout: (ms, callback) => {
				delays.push(ms)
				callback()
				return { cancel() {} }
			},
		},
		ags: { ...gnim },
		"widget/shared/Placeholder": {
			Placeholder: (props) => make("placeholder", props),
		},
		"./SubmenuControls": {
			ToggleButton: (props) => make("toggle", props),
			Menu: (props) => make("menu", props),
			quick_settings_submenu: {
				opened: opened_menu,
				toggle(name: string) {
					set_opened_menu(opened_menu.peek() === name ? "" : name)
				},
			},
		},
		"$lib/hyprland": await load_hyprland({
			hyprland: {
				get focusedMonitor() {
					return { name: state.focused }
				},
				connect: (signal: string, callback: () => void) => {
					handlers.set(signal, callback)
					signals.set(++serial, signal)
					return serial
				},
				disconnect: (id: number) => handlers.delete(signals.get(id)!),
				message_async: async (command: string) => {
					if (command === "j/monitors all") {
						reads.push(command)
						return state.read()
					}

					messages.push(command)
					const reply = await state.write(command)
					if (reply === "ok" && command.includes("disabled ="))
						state.monitors = (
							state.monitors as ReturnType<typeof monitor>[]
						).map((monitor) =>
							command.includes(`output = ${JSON.stringify(monitor.name)},`)
								? { ...monitor, disabled: command.includes("disabled = true") }
								: monitor,
						)
					return reply
				},
			},
		}),
		"$service/monitor_configuration": monitor_configuration,
		"$shell/options": {
			default: { transition: { duration: 0 } },
			scaled: (px: number) =>
				scale_option.as((s) => Math.round((px * s) / 100)),
		},
	}

	const { DisplayMirroring } = await load_module(
		"widget/Bar/components/QuickSettings/components/DisplayMirroring.tsx",
		imports,
	)
	await tick()

	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	let mounted = mount(() => DisplayMirroring.Selector())
	await tick()

	const buttons = () =>
		nodes(mounted.tree).filter((node) => node.type === "button")
	const entry = (name: string) =>
		buttons().find((button) =>
			nodes(button).some(
				(node) =>
					node.type === "label" && String(node.props.label).includes(name),
			),
		)
	return {
		DisplayMirroring,
		state,
		reads,
		messages,
		errors,
		handlers,
		delays,
		root: () => mounted.tree,
		dispose: () => mounted.dispose(),
		remount: async () => {
			mounted = mount(() => DisplayMirroring.Selector())
			await tick()
		},
		open: set_opened_menu,
		opened: opened_menu,
		buttons,
		labels: () =>
			buttons().map(
				(button) =>
					nodes(button).find((node) => node.type === "label").props.label,
			),
		click: async (name: string) => {
			const button = entry(name)
			assert.ok(button, name)
			button.emit("clicked")
			await tick()
			await tick()
		},
		restore: () => {
			mounted.dispose()
			error_mock.mock.restore()
		},
	}
}

test("externally mirrored target can be unmirrored without a saved snapshot", async (t) => {
	const target = monitor("DP-1", {
		mirrorOf: "eDP-1",
		width: 2560,
		height: 1440,
		x: 2560,
		y: 120,
		scale: 1.5,
		transform: 1,
	})
	const fixture = await display_mirroring_fixture(t, {
		monitors: [monitor("eDP-1"), target],
	})
	try {
		const [button] = fixture.buttons()
		assert.ok(button)
		assert.notEqual(button.props.sensitive, false)
		await fixture.click("DP-1")
		assert.deepEqual(fixture.reads, [
			"j/monitors all",
			"j/monitors all",
			"j/monitors all",
			"j/monitors all",
		])
		assert.deepEqual(fixture.messages, [
			'eval hl.monitor({ output = "DP-1", mode = "2560x1440@60", position = "2560x120", scale = 1.5, transform = 1, mirror = "eDP-1", disabled = true })',
			'eval hl.monitor({ output = "DP-1", mode = "2560x1440@60", position = "2560x120", scale = 1.5, transform = 1, mirror = "none", disabled = false })',
		])
		assert.deepEqual(fixture.errors, [])
	} finally {
		fixture.restore()
	}
})

test("numeric mirror IDs are restored using their connector names", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [
			monitor("eDP-1", { id: 0 }),
			monitor("DP-1", { id: 2, mirrorOf: "0" }),
		],
	})
	try {
		await fixture.click("DP-1")
		assert.match(fixture.messages[0], /mirror = "eDP-1", disabled = true/)
		assert.match(fixture.messages[1], /mirror = "none", disabled = false/)
		assert.deepEqual(fixture.errors, [])
	} finally {
		fixture.restore()
	}
})

test("mirroring prefers the focused source and unmirroring restores the saved snapshot", async (t) => {
	const panel = monitor("eDP-1")
	const external = monitor("DP-1", { x: 1920, scale: 1.25 })
	const third = monitor("HDMI-A-1", { x: 3840 })
	const fixture = await display_mirroring_fixture(t, {
		monitors: [external, panel, third],
		focused: "eDP-1",
	})
	try {
		assert.deepEqual(fixture.labels(), [
			"External (DP-1) ",
			"External (HDMI-A-1) ",
		])
		await fixture.click("DP-1")
		assert.deepEqual(fixture.messages, [
			'eval hl.monitor({ output = "DP-1", mode = "1920x1080@60", position = "1920x0", scale = 1.25, transform = 0, mirror = "eDP-1" })',
		])

		fixture.state.monitors = [
			{ ...external, mirrorOf: "eDP-1", x: 0, scale: 1 },
			panel,
			third,
		]
		fixture.handlers.get("monitor-added")!()
		await tick()
		assert.deepEqual(fixture.labels(), [
			"External (DP-1) (Mirrored)",
			"External (HDMI-A-1) ",
		])

		await fixture.click("DP-1")
		assert.equal(
			fixture.messages[1],
			'eval hl.monitor({ output = "DP-1", mode = "1920x1080@60", position = "0x0", scale = 1, transform = 0, mirror = "eDP-1", disabled = true })',
		)
		assert.equal(
			fixture.messages[2],
			'eval hl.monitor({ output = "DP-1", mode = "1920x1080@60", position = "1920x0", scale = 1.25, transform = 0, mirror = "none", disabled = false })',
		)
		assert.deepEqual(fixture.errors, [])
	} finally {
		fixture.restore()
	}
})

test("the first enabled unmirrored monitor is the source when the focused one is ineligible", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [
			monitor("eDP-1", { disabled: true }),
			monitor("DP-1", { mirrorOf: "HDMI-A-1" }),
			monitor("HDMI-A-1"),
			monitor("DP-2"),
		],
		focused: "eDP-1",
	})
	try {
		assert.deepEqual(fixture.labels(), [
			"External (DP-1) (Mirrored)",
			"External (DP-2) ",
		])
		await fixture.click("DP-2")
		assert.match(fixture.messages[0], /output = "DP-2".*mirror = "HDMI-A-1"/)
	} finally {
		fixture.restore()
	}
})

test("unmirroring waits for the output to disable and retains its snapshot during removal", async (t) => {
	const panel = monitor("eDP-1")
	const external = monitor("DP-1", { x: 1920, scale: 1.25 })
	const fixture = await display_mirroring_fixture(t, {
		monitors: [panel, external],
	})
	try {
		await fixture.click("DP-1")

		fixture.state.monitors = [panel, { ...external, x: 0, mirrorOf: "eDP-1" }]
		const read = fixture.state.read
		let disabled_reads = 0
		let removed = false
		fixture.state.read = async () => {
			const monitors = fixture.state.monitors as ReturnType<typeof monitor>[]
			if (monitors.some((monitor) => monitor.disabled)) {
				disabled_reads++
				if (disabled_reads < 3)
					return JSON.stringify(
						monitors.map((monitor) => ({ ...monitor, disabled: false })),
					)
				if (!removed) {
					removed = true
					fixture.handlers.get("monitor-removed")!()
				}
			}
			return read()
		}
		let refuse_restore = true
		fixture.state.write = async (command) => {
			if (refuse_restore && command.includes('mirror = "none"'))
				return "restore refused"
			return "ok"
		}

		await fixture.click("DP-1")
		assert.ok(fixture.delays.length > 0)
		assert.ok(fixture.delays.every((delay) => delay === 25))
		assert.match(fixture.messages[1], /disabled = true/)
		assert.match(
			fixture.messages[2],
			/position = "1920x0".*scale = 1.25.*mirror = "none", disabled = false/,
		)
		assert.match(String(fixture.errors[0][1]), /restore refused/)

		refuse_restore = false
		fixture.handlers.get("monitor-added")!()
		await tick()
		await fixture.click("DP-1")
		assert.match(
			fixture.messages.at(-1)!,
			/position = "1920x0".*scale = 1.25.*mirror = "none", disabled = false/,
		)
	} finally {
		fixture.restore()
	}
})

test("a refused output reset leaves the mirrored display enabled", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [monitor("eDP-1"), monitor("DP-1", { mirrorOf: "eDP-1" })],
	})
	try {
		fixture.state.reply = "reset refused"
		await fixture.click("DP-1")
		assert.equal(fixture.messages.length, 1)
		assert.match(fixture.messages[0], /disabled = true/)
		assert.equal((fixture.state.monitors as any[])[1].disabled, false)
		assert.equal(fixture.errors.length, 1)
		assert.match(String(fixture.errors[0][1]), /reset refused/)
	} finally {
		fixture.restore()
	}
})

test("a failed unmirror restores the enabled mirror and preserves its saved layout", async (t) => {
	const panel = monitor("eDP-1")
	const external = monitor("DP-1", { x: 1920, scale: 1.25 })
	const fixture = await display_mirroring_fixture(t, {
		monitors: [panel, external],
	})
	try {
		await fixture.click("DP-1")
		fixture.state.monitors = [panel, { ...external, x: 0, mirrorOf: "eDP-1" }]
		fixture.state.write = async (command) =>
			command.includes('mirror = "none"') ? "unmirror refused" : "ok"
		await fixture.click("DP-1")
		assert.equal(fixture.messages.length, 4)
		assert.match(fixture.messages[3], /mirror = "eDP-1", disabled = false/)
		assert.equal((fixture.state.monitors as any[])[1].disabled, false)
		assert.equal(fixture.errors.length, 1)
		assert.match(String(fixture.errors[0][1]), /unmirror refused/)

		fixture.state.write = async () => "ok"
		await fixture.click("DP-1")
		assert.match(
			fixture.messages.at(-1)!,
			/position = "1920x0".*mirror = "none"/,
		)
	} finally {
		fixture.restore()
	}
})

test("a reset that never disables times out and restores the display", async (t) => {
	const panel = monitor("eDP-1")
	const external = monitor("DP-1", { mirrorOf: "eDP-1" })
	const fixture = await display_mirroring_fixture(t, {
		monitors: [panel, external],
	})
	try {
		fixture.state.read = async () => JSON.stringify([panel, external])
		await fixture.click("DP-1")
		assert.equal(fixture.delays.length, 20)
		assert.deepEqual(fixture.delays, Array(20).fill(25))
		assert.equal(fixture.messages.length, 2)
		assert.match(fixture.messages[1], /mirror = "eDP-1", disabled = false/)
		assert.equal(fixture.errors.length, 1)
		assert.match(
			String(fixture.errors[0][1]),
			/Timed out disabling monitor: DP-1/,
		)
	} finally {
		fixture.restore()
	}
})

test("a failed monitor read during reset restores the display and reports the cause", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [monitor("eDP-1"), monitor("DP-1", { mirrorOf: "eDP-1" })],
	})
	try {
		let reads = 0
		const read = fixture.state.read
		fixture.state.read = async () => (++reads === 1 ? read() : "not json")
		await fixture.click("DP-1")
		assert.equal(fixture.messages.length, 2)
		assert.match(fixture.messages[1], /mirror = "eDP-1", disabled = false/)
		assert.equal(fixture.errors.length, 1)
		assert.ok(fixture.errors[0][1] instanceof SyntaxError)
	} finally {
		fixture.restore()
	}
})

test("a monitor disappearing during reset reports the disappearance without leaving work pending", async (t) => {
	const panel = monitor("eDP-1")
	const fixture = await display_mirroring_fixture(t, {
		monitors: [panel, monitor("DP-1", { mirrorOf: "eDP-1" })],
	})
	try {
		let reads = 0
		const read = fixture.state.read
		fixture.state.read = async () =>
			++reads === 1 ? read() : JSON.stringify([panel])
		await fixture.click("DP-1")
		assert.equal(fixture.messages.length, 2)
		assert.match(fixture.messages[1], /mirror = "eDP-1", disabled = false/)
		assert.equal(fixture.delays.length, 0)
		assert.equal(fixture.errors.length, 1)
		assert.match(String(fixture.errors[0][1]), /Monitor disappeared: DP-1/)
	} finally {
		fixture.restore()
	}
})

test("a failed mirror rollback is reported separately from the unmirror failure", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [monitor("eDP-1"), monitor("DP-1", { mirrorOf: "eDP-1" })],
	})
	try {
		fixture.state.write = async (command) =>
			command.includes("disabled = true") ? "ok" : "enable refused"
		await fixture.click("DP-1")
		assert.equal(fixture.messages.length, 3)
		assert.deepEqual(
			fixture.errors.map(([tag]) => tag),
			[
				"display_mirroring: Failed to restore display",
				"display_mirroring: Failed to change display configuration",
			],
		)
	} finally {
		fixture.restore()
	}
})

test("a target without any source monitor logs and sends nothing", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [monitor("eDP-1", { mirrorOf: "DP-1" }), monitor("DP-1")],
		focused: "DP-1",
	})
	try {
		await fixture.click("eDP-1")
		fixture.state.monitors = [
			monitor("eDP-1", { disabled: true }),
			monitor("DP-1"),
		]
		await fixture.click("eDP-1")
		assert.equal(fixture.messages.length, 2)
		assert.match(fixture.messages[0], /disabled = true/)
		assert.match(fixture.messages[1], /mirror = "none", disabled = false/)

		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", { disabled: true }),
		]
		await fixture.click("eDP-1")
		assert.deepEqual(fixture.errors, [
			["display_mirroring: No source monitor available"],
		])
		assert.equal(fixture.messages.length, 2)
	} finally {
		fixture.restore()
	}
})

test("a rejected command is logged, not remembered and does not refresh", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		fixture.state.reply = "error: bad monitor"
		const reads = fixture.reads.length
		await fixture.click("DP-1")
		assert.equal(fixture.reads.length, reads + 1)
		assert.equal(fixture.errors.length, 1)
		assert.equal(
			fixture.errors[0][0],
			"display_mirroring: Failed to change display configuration",
		)
		assert.match(String(fixture.errors[0][1]), /bad monitor/)

		fixture.state.reply = "ok"
		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", { x: 50, mirrorOf: "eDP-1" }),
		]
		await fixture.click("DP-1")
		assert.match(fixture.messages.at(-1)!, /position = "50x0".*mirror = "none"/)
	} finally {
		fixture.restore()
	}
})

test("monitor read failures are logged with the read tag and keep the list", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		const before = fixture.labels()
		const failure = new Error("socket closed")
		fixture.state.read = async () => {
			throw failure
		}
		fixture.handlers.get("monitor-added")!()
		await tick()

		fixture.state.read = async () => "not json"
		fixture.handlers.get("monitor-removed")!()
		await tick()

		fixture.state.read = async () => JSON.stringify({ name: "DP-1" })
		fixture.handlers.get("monitor-added")!()
		await tick()

		fixture.state.read = async () =>
			JSON.stringify([monitor("DP-1", { width: 0 })])
		fixture.handlers.get("monitor-added")!()
		await tick()

		fixture.state.read = async () =>
			JSON.stringify([monitor("DP-1", { mirrorOf: 3 })])
		fixture.handlers.get("monitor-added")!()
		await tick()
		assert.deepEqual(
			fixture.errors.map(([tag]) => tag),
			Array(5).fill("display_mirroring.read:"),
		)
		assert.equal(fixture.errors[0][1], failure)
		assert.ok(fixture.errors[1][1] instanceof SyntaxError)
		assert.equal(
			(fixture.errors[2][1] as Error).message,
			"Invalid monitor configuration",
		)
		assert.deepEqual(fixture.labels(), before)

		await fixture.click("DP-1")
		assert.equal(fixture.errors.length, 6)
		assert.deepEqual(fixture.messages, [])
	} finally {
		fixture.restore()
	}
})

test("a disabled monitor missing geometry invalidates the monitor snapshot", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [
			monitor("eDP-1"),
			{ name: "DP-1", model: "External", disabled: true },
		],
	})
	try {
		assert.equal(fixture.errors.length, 1)
		assert.equal(
			(fixture.errors[0][1] as Error).message,
			"Invalid monitor configuration",
		)
		assert.deepEqual(fixture.labels(), [])
		const [placeholder, list] = nodes(fixture.root()).filter(
			(node) => node.type === "revealer",
		)
		assert.equal(placeholder.revealChild, true)
		assert.equal(list.revealChild, false)
	} finally {
		fixture.restore()
	}
})

test("disabled monitors with zero geometry are hidden", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		monitors: [
			monitor("eDP-1"),
			monitor("DP-1", { disabled: true, width: 0, height: 0, scale: 0 }),
		],
	})
	try {
		assert.deepEqual(fixture.errors, [])
		assert.deepEqual(fixture.labels(), [])
	} finally {
		fixture.restore()
	}
})

test("a click while one is pending is ignored", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		let release: () => void = () => {}
		const read = fixture.state.read
		fixture.state.read = () =>
			new Promise((resolve) => {
				release = () => resolve(read())
			})
		const button = fixture.buttons()[0]
		button.emit("clicked")
		button.emit("clicked")
		fixture.buttons()[0].emit("clicked")
		await tick()
		assert.equal(fixture.reads.length, 2)

		fixture.state.read = read
		release()
		await tick()
		await tick()
		assert.equal(fixture.messages.length, 1)

		fixture.buttons()[0].emit("clicked")
		await tick()
		await tick()
		assert.equal(fixture.messages.length, 2)
	} finally {
		fixture.restore()
	}
})

test("a snapshot is dropped once its monitor disappears", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		await fixture.click("DP-1")
		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", { disabled: true }),
		]
		fixture.handlers.get("monitor-removed")!()
		await tick()

		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", { x: 77, mirrorOf: "eDP-1" }),
		]
		fixture.handlers.get("monitor-added")!()
		await tick()
		await fixture.click("DP-1")
		assert.match(fixture.messages.at(-1)!, /position = "77x0".*mirror = "none"/)
	} finally {
		fixture.restore()
	}
})

test("a snapshot is dropped once its monitor disappears after a failed unmirror", async (t) => {
	const panel = monitor("eDP-1")
	const external = monitor("DP-1", { x: 1920 })
	const fixture = await display_mirroring_fixture(t, {
		monitors: [panel, external],
	})
	try {
		await fixture.click("DP-1")
		fixture.state.monitors = [panel, { ...external, x: 0, mirrorOf: "eDP-1" }]
		fixture.state.write = async (command) =>
			command.includes('mirror = "none"') ? "unmirror refused" : "ok"
		await fixture.click("DP-1")

		fixture.state.write = async () => "ok"
		fixture.state.monitors = [panel, monitor("DP-1", { disabled: true })]
		fixture.handlers.get("monitor-removed")!()
		await tick()
		fixture.state.monitors = [
			panel,
			monitor("DP-1", { x: 77, mirrorOf: "eDP-1" }),
		]
		fixture.handlers.get("monitor-added")!()
		await tick()
		await fixture.click("DP-1")
		assert.match(fixture.messages.at(-1)!, /position = "77x0".*mirror = "none"/)
	} finally {
		fixture.restore()
	}
})

test("snapshots survive a remount and only the open menu refreshes", async (t) => {
	const fixture = await display_mirroring_fixture(t, { opened: "" })
	try {
		assert.deepEqual(fixture.reads, [])

		fixture.open("wifi-selector")
		await tick()
		assert.deepEqual(fixture.reads, [])

		fixture.open("mirror-selector")
		await tick()
		assert.equal(fixture.reads.length, 1)

		await fixture.click("DP-1")
		fixture.dispose()
		assert.equal(fixture.handlers.size, 0)

		const reads = fixture.reads.length
		fixture.open("wifi-selector")
		fixture.open("mirror-selector")
		await tick()
		assert.equal(fixture.reads.length, reads)

		await fixture.remount()
		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", { x: 5, mirrorOf: "eDP-1" }),
		]
		fixture.handlers.get("monitor-added")!()
		await tick()
		await fixture.click("DP-1")
		assert.match(
			fixture.messages.at(-1)!,
			/position = "1920x0".*mirror = "none"/,
		)
	} finally {
		fixture.restore()
	}
})

test("only the latest monitor read updates the list", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		const pending: ((value: string) => void)[] = []
		fixture.state.read = () => new Promise((resolve) => pending.push(resolve))
		fixture.handlers.get("monitor-added")!()
		fixture.handlers.get("monitor-removed")!()
		pending[1](
			JSON.stringify([monitor("eDP-1"), monitor("HDMI-A-1", { x: 1 })]),
		)
		await tick()

		pending[0](JSON.stringify([monitor("eDP-1"), monitor("DP-9")]))
		await tick()
		assert.deepEqual(fixture.labels(), ["External (HDMI-A-1) "])

		fixture.dispose()
	} finally {
		fixture.restore()
	}
})

test("toggle opens the mirror menu and entries scale their icon", async (t) => {
	const fixture = await display_mirroring_fixture(t, {
		scale: 150,
		opened: "",
	})
	const toggle_root = mount(() => fixture.DisplayMirroring.Toggle())
	try {
		const toggle = toggle_root.tree
		assert.equal(toggle.props.active(), false)
		toggle.props.on_toggle()
		await tick()
		assert.equal(fixture.opened.peek(), "mirror-selector")
		assert.equal(toggle.props.active(), true)
		assert.deepEqual(fixture.labels(), ["External (DP-1) "])
		toggle.props.on_toggle()
		assert.equal(fixture.opened.peek(), "")
		assert.equal(toggle.props.active(), false)
		const image = nodes(fixture.buttons()[0]).find(
			(node) => node.type === "image",
		)
		assert.equal(image.pixelSize, 24)
		assert.equal(image.props.iconName, icons.default.ui.projector)
	} finally {
		toggle_root.dispose()
		fixture.restore()
	}
})

test("a click that finishes after unmount preserves the saved monitor position", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		let release: () => void = () => {}
		const read = fixture.state.read
		fixture.state.read = () => {
			const reply = read()
			return new Promise((resolve) => {
				release = () => resolve(reply)
			})
		}

		fixture.buttons()[0].emit("clicked")
		await tick()

		fixture.dispose()
		fixture.state.read = read
		fixture.state.monitors = [monitor("eDP-1"), monitor("HDMI-A-1")]
		release()
		await tick()
		await tick()
		assert.equal(fixture.messages.length, 1)
		assert.deepEqual(fixture.labels(), ["External (DP-1) "])

		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", { x: 5, mirrorOf: "eDP-1" }),
		]
		await fixture.remount()
		await fixture.click("DP-1")
		assert.match(
			fixture.messages.at(-1)!,
			/position = "1920x0".*mirror = "none"/,
		)
	} finally {
		fixture.restore()
	}
})

test("connector reuse cannot restore the previous output's identity", async (t) => {
	const fixture = await display_mirroring_fixture(t)
	try {
		await fixture.click("DP-1")
		fixture.state.monitors = [
			monitor("eDP-1"),
			monitor("DP-1", {
				description: "Replacement",
				model: "New",
				x: 77,
				mirrorOf: "eDP-1",
			}),
		]
		await fixture.click("DP-1")
		assert.match(fixture.messages.at(-1)!, /Replacement.*position = "77x0"/)
	} finally {
		fixture.restore()
	}
})
