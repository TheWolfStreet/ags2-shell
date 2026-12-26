import assert from "node:assert/strict"
import test from "node:test"

import { create_jsx, emitter, gnim, nodes, tick } from "../helpers.ts"
import { load_module } from "../load_module.ts"

async function settings_fixture({
	visible,
	workspace,
	clients,
}: {
	visible: boolean
	workspace: number
	clients: Record<string, unknown>[]
}) {
	const calls: string[] = []
	const dialog = { visible, show: () => calls.push("show") }
	const { Settings } = await load_module("widget/Settings/index.tsx", {
		ags: gnim,
		"$lib/app": {
			default: {
				get_application_id: () => "io.Astal.ags2-shell",
				get_window: (name: string) =>
					name === "settings-dialog"
						? dialog
						: { hide: () => calls.push(`hide:${name}`) },
			},
		},
		"ags/gtk4": {
			Gtk: {
				StackTransitionType: { SLIDE_LEFT_RIGHT: 1 },
				Align: { CENTER: 3 },
				Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
				Window: "window",
			},
		},
		"ags/gtk4/jsx-runtime": create_jsx(),
		"./components/pages": { create_pages: () => [] },
		"$lib/gtk": { bind_stack_page: () => () => {} },
		"$lib/hyprland": {
			hyprland: { clients, focusedWorkspace: { id: workspace } },
		},
		"$lib/windowing": {
			focus_client: async (client) => calls.push(`focus:${client.address}`),
			move_client_to_workspace: async (client, id) =>
				calls.push(`move:${client.address}:${id}`),
			raise_client: async (client) => calls.push(`raise:${client.address}`),
		},
		"$lib/option_schema": {
			collect_options: () => [],
			is_changed: (opt) => opt() !== opt.get_default(),
		},
		"$shell/options": {
			default: {},
			scaled: (px: number) => px,
		},
	})
	return { button: Settings.Button(), calls }
}

function own(workspace: number) {
	return {
		address: "0xshell",
		class: "io.Astal.ags2-shell",
		title: "Settings",
		workspace: { id: workspace },
	}
}

const other_app = {
	address: "0xother",
	class: "org.gnome.Settings",
	title: "Settings",
	workspace: { id: 1 },
}

test("opening Settings shows it when it is closed", async () => {
	const fixture = await settings_fixture({
		visible: false,
		workspace: 1,
		clients: [],
	})
	fixture.button.props.onClicked()
	await tick()
	assert.deepEqual(fixture.calls, ["hide:quicksettings", "show"])
})

test("an open Settings window is focused and raised, and brought over from another workspace", async () => {
	const here = await settings_fixture({
		visible: true,
		workspace: 2,
		clients: [other_app, own(2)],
	})
	here.button.props.onClicked()
	await tick()
	assert.deepEqual(here.calls, [
		"hide:quicksettings",
		"focus:0xshell",
		"raise:0xshell",
	])

	const elsewhere = await settings_fixture({
		visible: true,
		workspace: 3,
		clients: [other_app, own(2)],
	})
	elsewhere.button.props.onClicked()
	await tick()
	assert.deepEqual(elsewhere.calls, [
		"hide:quicksettings",
		"move:0xshell:3",
		"focus:0xshell",
		"raise:0xshell",
	])
})

test("the pager selects the stack page bound to the settings stack", async () => {
	const pages = ["Appearance", "Shell", "System"].map((name) => ({
		name,
		icon_name: `${name}-icon`,
		widget: { page: name } as Record<string, any>,
	}))
	let window
	let dispose!: () => void
	let stack

	function host(type, props) {
		const node = {
			type,
			props,
			children: [props.children].flat().filter(Boolean),
		}
		if (type === "window")
			window = Object.assign(node, { measure: () => [0, 0] })
		if (type === "stack") {
			stack = Object.assign(emitter({ fields: node }), {
				visible_child: null,
				get_child_by_name(name: string) {
					return pages.find((page) => page.name === name)?.widget ?? null
				},
				get_first_child: () => pages[0].widget,
			})
			for (const [index, page] of pages.entries()) {
				page.widget.visible = true
				page.widget.get_next_sibling = () => pages[index + 1]?.widget ?? null
			}
			return stack
		}
		return node
	}
	const { bind_stack_page } = await load_module("lib/gtk.ts", {
		"ags/gtk4": { Gtk: {} },
		"gi://Pango": { default: {} },
	})

	const { Settings } = await load_module("widget/Settings/index.tsx", {
		ags: {
			...gnim,
			createRoot: (fn) =>
				gnim.createRoot((release) => {
					dispose = release
					return fn(release)
				}),
		},
		"$lib/app": {
			default: { get_window: () => null },
		},
		"ags/gtk4": {
			Gtk: {
				StackTransitionType: { SLIDE_LEFT_RIGHT: 1 },
				Align: { CENTER: 3 },
				Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
				Window: "window",
				StackPage: "page",
			},
		},
		"ags/gtk4/jsx-runtime": create_jsx(host),
		"./components/pages": { create_pages: () => pages },
		"$lib/hyprland": { hyprland: { clients: [] } },
		"$lib/windowing": {
			focus_client: () => {},
			move_client_to_workspace: () => {},
			raise_client: () => {},
		},
		"$lib/gtk": { bind_stack_page },
		"$lib/option_schema": {
			collect_options: () => [],
			is_changed: (opt) => opt() !== opt.get_default(),
		},
		"$shell/options": {
			default: {},
			scaled: (px: number) => px,
		},
	})

	Settings.preload()
	const stack_node = nodes(window, "stack")[0]
	assert.deepEqual(
		nodes(stack_node, "page").map(({ props }) => [
			props.name,
			props.iconName,
			props.child,
		]),
		pages.map(({ name, icon_name, widget }) => [name, icon_name, widget]),
	)
	assert.equal(stack_node, stack)
	assert.equal(stack.visible_child, pages[0].widget)
	assert.equal(pages[0].widget.visible, true)
	assert.equal(pages[1].widget.visible, false)
	assert.equal(stack.listeners.size, 1)

	const pager = nodes(window, "button").filter(
		(button) => nodes(button, "label").length,
	)
	pager[2].props.onClicked()
	assert.equal(stack.visible_child, pages[2].widget)
	assert.equal(pages[0].widget.visible, false)
	assert.equal(pages[2].widget.visible, true)
	assert.equal(pager[2].class, "active")
	assert.equal(pager[0].class, "")

	dispose()
	assert.equal(stack.listeners.size, 0)
	pager[1].props.onClicked()
	assert.equal(stack.visible_child, pages[2].widget)
	assert.equal(pager[2].class, "active")
})
