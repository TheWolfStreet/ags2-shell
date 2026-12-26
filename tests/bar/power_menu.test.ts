import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import {
	create_jsx,
	gnim,
	mount,
	nodes,
	revealer_transitions,
	tick,
} from "../helpers.ts"

function fake_window(log: string[], name: string) {
	return {
		visible: false,
		requested: false,
		set_requested_visible(value) {
			this.requested = value
			this.show()
		},
		is_visible() {
			return this.visible
		},
		show() {
			this.visible = true
			log.push(`${name}.show`)
		},
		hide() {
			this.visible = false
			log.push(`${name}.hide`)
		},
	}
}

async function power_fixture(
	t: TestContext,
	{ layout = "line", exec = async (_command: string) => "" } = {},
) {
	const log: string[] = []
	const errors: unknown[][] = []
	const windows = {
		verification: fake_window(log, "verification") as any,
		powermenu: fake_window(log, "powermenu"),
	}
	t.mock.method(console, "error", (...args) => {
		if (!String(args[0]).includes("ExperimentalWarning")) errors.push(args)
	})
	const roots: { dispose: () => void }[] = []
	const focused: unknown[] = []
	t.after(() => {
		for (const root of roots) root.dispose()
	})
	const [layout_state, set_layout] = gnim.createState(layout)
	const jsx = create_jsx((type, props) => ({
		type,
		props,
		grab_focus: () => focused.push(type),
	}))

	const module = await load_module("widget/PowerMenu/index.tsx", {
		ags: {
			createState: gnim.createState,
			With: gnim.With,
		},
		"ags/process": {
			execAsync: (command) => {
				log.push(`exec:${command}`)
				return exec(command)
			},
		},
		"ags/gtk4": {
			Gtk: {
				Align: { END: 2 },
				RevealerTransitionType: revealer_transitions,
				Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"$lib/app": { default: { get_window: (name) => windows[name] ?? null } },
		"widget/shared/PopupWindow": {
			PopupWindow: (props) => jsx.jsx("popup", props),
		},
		"widget/Bar/components/PanelButton": {
			PanelButton: (props) => jsx.jsx("panel", props),
		},
		"$lib/icons": {
			default: {
				powermenu: {
					shutdown: "shutdown-icon",
					logout: "logout-icon",
					reboot: "reboot-icon",
					sleep: "sleep-icon",
				},
			},
		},
		"$shell/options": {
			default: {
				powermenu: {
					layout: layout_state,
					labels: gnim.createState(true)[0],
					sleep: gnim.createState("systemctl suspend")[0],
					reboot: gnim.createState("systemctl reboot")[0],
					logout: gnim.createState("logout")[0],
					shutdown: gnim.createState("shutdown now")[0],
				},
			},
			scaled: (value) => value,
		},
	})

	const mounted = mount(() => module.PowerMenu.VerificationModal())
	roots.push(mounted)
	const modal = mounted.tree
	const [cancel, confirm] = nodes(modal, "button")
	const [title, description] = nodes(modal, "label")
	return {
		module,
		set_layout,
		mount_window: () => {
			const root = mount(() => module.PowerMenu.Window())
			roots.push(root)
			return root.tree
		},
		mount_button: () => {
			const root = mount(() => module.PowerMenu.Button())
			roots.push(root)
			return root.tree
		},
		windows,
		log,
		focused,
		errors,
		modal,
		dispose_modal: mounted.dispose,
		cancel,
		confirm,
		title,
		description,
	}
}

test("the menu lays out its four actions by the configured layout", async (t) => {
	const line = await power_fixture(t, { layout: "line" })
	const menu = line.mount_window()
	assert.equal(menu.name, "powermenu")
	assert.equal(menu.transition_type, revealer_transitions.CROSSFADE)
	assert.deepEqual(nodes(menu, "box")[0].cssClasses, [
		"powermenu",
		"horizontal",
		"line",
	])
	const labels = nodes(menu, "label").map((node) => node.label)
	assert.deepEqual(labels, ["Shutdown", "Log Out", "Reboot", "Sleep"])
	const rows = nodes(menu, "box").filter((node) => node.homogeneous)
	assert.equal(rows.length, 1)
	assert.equal(rows[0].orientation, 0)
	line.set_layout("box")
	assert.deepEqual(nodes(menu, "box")[0].cssClasses, [
		"powermenu",
		"horizontal",
		"box",
	])
	assert.equal(
		nodes(menu, "box").some((node) => node === rows[0]),
		false,
	)
	assert.deepEqual(
		nodes(menu, "box")
			.filter(
				(node) => node.orientation === 1 && nodes(node, "button").length === 2,
			)
			.map((node) => nodes(node, "label").map((label) => label.label)),
		[
			["Shutdown", "Log Out"],
			["Reboot", "Sleep"],
		],
	)

	const grid = await power_fixture(t, { layout: "box" })
	const boxed = grid.mount_window()
	const columns = nodes(boxed, "box").filter(
		(node) => node.orientation === 1 && nodes(node, "button").length === 2,
	)
	assert.deepEqual(
		columns.map((column) => nodes(column, "label").map((node) => node.label)),
		[
			["Shutdown", "Log Out"],
			["Reboot", "Sleep"],
		],
	)

	const unknown = await power_fixture(t, { layout: "other" })
	assert.equal(nodes(unknown.mount_window(), "button").length, 0)

	const button = line.mount_button()
	assert.equal(button.target_window, "powermenu")
})

test("an action button asks for confirmation once", async (t) => {
	const fixture = await power_fixture(t)
	const menu = fixture.mount_window()
	nodes(menu, "button")[2].emit("clicked")
	assert.equal(fixture.title.label, "Reboot")
	assert.equal(fixture.description.label, "Confirm action")
	assert.deepEqual(fixture.log, ["verification.show"])

	fixture.module.PowerMenu.request_action_confirmation("sleep")
	assert.equal(fixture.title.label, "Reboot")
	assert.deepEqual(fixture.log, ["verification.show"])
})

test("confirmation is skipped without a verification window", async (t) => {
	const fixture = await power_fixture(t)
	fixture.windows.verification = null
	fixture.module.PowerMenu.request_action_confirmation("sleep")
	assert.equal(fixture.title.label, "")
})

test("confirming runs the configured command after closing both windows", async (t) => {
	const fixture = await power_fixture(t)
	fixture.module.PowerMenu.request_action_confirmation("shutdown")
	fixture.log.length = 0
	fixture.confirm.emit("clicked")
	await tick()
	assert.deepEqual(fixture.log, [
		"verification.hide",
		"powermenu.hide",
		"exec:shutdown now",
	])
	assert.equal(fixture.confirm.sensitive, true)
	assert.equal(fixture.errors.length, 0)
})

test("a failed command is logged and the confirmation reopens with the error", async (t) => {
	let finish: (value: unknown) => void = () => {}
	const fixture = await power_fixture(t, {
		exec: () =>
			new Promise((_resolve, reject) => {
				finish = reject
			}),
	})

	fixture.module.PowerMenu.request_action_confirmation("reboot")
	fixture.log.length = 0
	fixture.confirm.emit("clicked")
	await tick()
	assert.equal(fixture.confirm.sensitive, false)
	assert.equal(fixture.cancel.sensitive, false)

	fixture.confirm.emit("clicked")
	await tick()
	assert.equal(
		fixture.log.filter((entry) => entry.startsWith("exec")).length,
		1,
	)

	fixture.module.PowerMenu.request_action_confirmation("sleep")
	assert.equal(fixture.title.label, "Reboot")

	fixture.windows.verification.visible = true
	finish(new Error("denied"))
	await tick()
	assert.equal(fixture.errors.length, 1)
	assert.equal(fixture.errors[0][0], "powermenu.reboot: Failed to run action")
	assert.equal((fixture.errors[0][1] as Error).message, "denied")
	assert.equal(
		fixture.description.label,
		"Could not reboot. Check the shell log.",
	)
	assert.equal(fixture.log.at(-1), "verification.show")
	assert.equal(fixture.windows.verification.requested, true)
	assert.equal(fixture.confirm.sensitive, true)

	fixture.module.PowerMenu.request_action_confirmation("sleep")
	assert.equal(fixture.title.label, "Reboot")

	fixture.windows.verification.visible = false
	fixture.module.PowerMenu.request_action_confirmation("sleep")
	assert.equal(fixture.description.label, "Confirm action")
	await tick()
})

test("confirm without a selected action does nothing and cancel hides", async (t) => {
	const fixture = await power_fixture(t)
	fixture.confirm.emit("clicked")
	await tick()
	assert.deepEqual(fixture.log, [])

	fixture.cancel.emit("clicked")
	assert.deepEqual(fixture.log, ["verification.hide"])

	fixture.modal.emit("notify::visible")
	assert.deepEqual(fixture.focused, [])

	fixture.modal.visible = true
	fixture.modal.emit("notify::visible")
	assert.deepEqual(fixture.focused, ["button"])
	fixture.dispose_modal()
	fixture.cancel.emit("clicked")
	assert.deepEqual(fixture.log, ["verification.hide"])
})
