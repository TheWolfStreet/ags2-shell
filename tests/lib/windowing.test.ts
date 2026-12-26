import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import {
	with_hyprland_command,
	emitter,
	gnim,
	mount,
	immediate_idle,
	capture_log,
} from "../helpers.ts"

async function load_windowing() {
	const windows = new Map<string, any>()
	const app = emitter({
		fields: {
			windows,
			get_window: (name: string) => windows.get(name) ?? null,
		},
	})
	const hyprland = emitter({
		fields: {
			monitors: [] as any[],
			clients: [] as any[],
			focusedWorkspace: null as { id: number } | null,
			messages: [] as string[],
			reply: "ok",
			async message_async(message: string) {
				this.messages.push(message)
				return this.reply
			},
		},
	})

	let root_builds = 0
	let root_disposals = 0
	const module = await load_module("lib/windowing.ts", {
		ags: {
			...gnim,
			createRoot: (build) => {
				root_builds++
				return gnim.createRoot((dispose) =>
					build(() => {
						root_disposals++
						dispose()
					}),
				)
			},
		},
		"ags/gtk4": {
			Gdk: { BUTTON_PRIMARY: 1, BUTTON_MIDDLE: 2, BUTTON_SECONDARY: 3 },
			Gtk: {},
		},
		"$lib/app": { default: app },
		"$lib/time": { idle: immediate_idle },
		"gi://AstalHyprland": { default: { Fullscreen: { FULLSCREEN: 2 } } },
		cairo: { default: { Region: class {} } },
		"$lib/hyprland": with_hyprland_command({ hyprland }),
	})
	return {
		module,
		app,
		hyprland,
		windows,
		root_builds: () => root_builds,
		root_disposals: () => root_disposals,
	}
}

test("ensure_window builds lazily once per name and retains each reactive root", async () => {
	const { module, app, windows, root_builds, root_disposals } =
		await load_windowing()
	const first = { name: "first" }
	const second = { name: "second" }
	assert.equal(root_builds(), 0)
	assert.equal(
		module.ensure_window("first", () => first),
		first,
	)
	windows.set("first", first)
	assert.equal(
		module.ensure_window("first", () => assert.fail("rebuilt")),
		first,
	)
	assert.equal(
		module.ensure_window("second", () => second),
		second,
	)
	assert.equal(root_builds(), 2)
	assert.equal(root_disposals(), 0)

	windows.delete("first")
	assert.equal(
		module.ensure_window("first", () => assert.fail("rebuilt")),
		null,
	)
	assert.equal(root_builds(), 2)
	app.emit("shutdown")
	assert.equal(root_disposals(), 0)
})

function client(fields: Record<string, unknown>): Record<string, any> {
	return emitter({
		fields: {
			class: "app",
			title: "Title",
			xwayland: false,
			floating: false,
			mapped: true,
			hidden: false,
			fullscreen: 0,
			fullscreenClient: 0,
			...fields,
		},
	})
}

test("placement tracking connects once, bumps its version and reconnects after shutdown", async () => {
	const { module, app, hyprland } = await load_windowing()
	assert.equal(hyprland.listeners.size, 0)

	module.create_workspace_clients(1)
	module.create_workspace_clients(2)
	module.create_window_client_list(gnim.createState(false)[0])
	assert.deepEqual(
		[...hyprland.listeners.values()].map((entry) => entry.event).sort(),
		["client-moved", "client-added", "client-removed", "event"].sort(),
	)

	let notified = 0
	module.client_placement_version.subscribe(() => notified++)
	let version = module.client_placement_version()
	for (const signal of ["client-moved", "client-added", "client-removed"]) {
		hyprland.emit(signal)
		assert.equal(module.client_placement_version(), ++version)
	}
	module.refresh_client_placement()
	assert.equal(module.client_placement_version(), version + 1)
	assert.equal(notified, 4)
	assert.equal(hyprland.listeners.size, 4)

	app.emit("shutdown")
	assert.equal(hyprland.listeners.size, 0)
	hyprland.emit("client-moved")
	hyprland.emit("client-added")
	hyprland.emit("client-removed")
	hyprland.emit("event", "resync", "")
	assert.equal(module.client_placement_version(), version + 1)
	assert.equal(notified, 4)

	module.refresh_client_placement()
	assert.equal(hyprland.listeners.size, 4)
	module.create_workspace_clients(1)
	assert.equal(hyprland.listeners.size, 4)
	hyprland.emit("client-removed")
	assert.equal(module.client_placement_version(), version + 3)
	assert.equal(notified, 6)
})

test("resync refreshes subscribed workspace and exclusive lists without a move signal", async () => {
	const { module, hyprland } = await load_windowing()
	const first = { id: 1 }
	const second = { id: 2 }
	const item = client({ address: "aa", workspace: first })
	hyprland.clients = [item]
	hyprland.focusedWorkspace = first
	const lists = [
		module.create_workspace_clients(first.id),
		module.create_workspace_clients(second.id),
		module.create_window_client_list(gnim.createState(true)[0]),
	]
	const counts = lists.map((list) => [list().length])
	const stops = lists.map((list, index) =>
		list.subscribe(() => counts[index].push(list.peek().length)),
	)

	item.workspace = second
	item.title = "updated"
	item.emit("notify::title")
	hyprland.emit("event", "windowtitlev2", "aa,updated")
	assert.deepEqual(counts, [[1], [0], [1]])
	hyprland.emit("event", "resync", "")
	assert.deepEqual(counts, [
		[1, 0],
		[0, 1],
		[1, 0],
	])
	for (const stop of stops) stop()
})

test("title and floating changes update membership without a collection event", async () => {
	const { module, hyprland } = await load_windowing()

	const item = client({
		xwayland: true,
		workspace: { id: 1 },
		title: "",
		floating: true,
	})

	hyprland.clients = [item]
	hyprland.emit("notify::clients")
	const { tree: list, dispose } = mount(() =>
		module.create_workspace_clients(1),
	)
	const changes: number[] = []
	const stop = list.subscribe(() => changes.push(list.peek().length))

	item.title = "Document"
	item.emit("notify::title")
	item.title = ""
	item.emit("notify::title")
	item.floating = false
	item.emit("notify::floating")
	assert.deepEqual(changes, [1, 0, 1])
	stop()
	dispose()
})

test("client lists keep titled or classed clients, sorted and filtered by workspace", async () => {
	const { module, hyprland } = await load_windowing()
	const late = client({ address: "a", workspace: { id: 3 } })
	const early = client({ address: "b", workspace: { id: 1 } })
	const untitled = client({ class: "", title: "", workspace: { id: 1 } })
	const titled = client({
		class: "",
		title: "Named",
		workspace: { id: 1 },
	})

	const nowhere = client({
		address: "c",
		workspace: { id: 3 },
	})

	const wine_menu = client({
		class: "steam_proton",
		title: "",
		xwayland: true,
		floating: true,
		workspace: { id: 1 },
	})

	const untitled_wayland = client({
		address: "d",
		title: "",
		floating: true,
		workspace: { id: 1 },
	})
	hyprland.clients = [late, null, early, untitled, titled, nowhere, wine_menu]
	hyprland.emit("notify::clients")
	assert.deepEqual(module.create_workspace_clients(3)(), [late, nowhere])
	assert.deepEqual(module.create_workspace_clients(1)(), [early, titled])

	const presenter = client({
		class: "org.kde.kdeconnect.daemon",
		title: "KDE Connect Daemon",
		floating: true,
		pinned: true,
		workspace: { id: 1 },
	})

	const fullscreen_video = client({
		address: "e",
		class: "mpv",
		title: "movie.mkv - mpv",
		fullscreen: 2,
		fullscreenClient: 2,
		workspace: { id: 1 },
	})

	const pinned_picture = client({
		address: "f",
		class: "librewolf",
		title: "Picture-in-Picture",
		floating: true,
		pinned: true,
		workspace: { id: 1 },
	})

	hyprland.clients = [
		early,
		untitled_wayland,
		wine_menu,
		presenter,
		fullscreen_video,
		pinned_picture,
	]
	hyprland.emit("notify::clients")
	assert.deepEqual(module.create_workspace_clients(1)(), [
		early,
		untitled_wayland,
		fullscreen_video,
		pinned_picture,
	])

	hyprland.clients = [late, null, early, untitled, titled, nowhere, wine_menu]
	hyprland.emit("notify::clients")
	const [exclusive, set_exclusive] = gnim.createState(false)
	const list = module.create_window_client_list(exclusive)
	assert.deepEqual(list(), [early, titled, late, nowhere])

	set_exclusive(true)
	assert.deepEqual(list(), [early, titled, late, nowhere])

	hyprland.focusedWorkspace = { id: 3 }
	hyprland.emit("notify::focused-workspace")
	assert.deepEqual(list(), [late, nowhere])
	assert.equal(module.get_client_workspace_id(client({})), null)
})

test("monitor fullscreen follows the special workspace, then the active one", async () => {
	const { module, hyprland } = await load_windowing()
	const target = {
		get_connector: () => "DP-1",
		get_geometry: () => ({ x: 100, y: 0 }),
	}
	const monitor = {
		id: 4,
		name: "DP-1",
		x: 100,
		y: 0,
		specialWorkspace: { id: 0 },
		activeWorkspace: { id: 2 },
	}
	const { tree: fullscreen, dispose } = mount(() =>
		module.create_monitor_fullscreen(target),
	)
	assert.equal(fullscreen(), false)

	hyprland.monitors = [monitor]
	const window = client({
		monitor: { id: 4 },
		workspace: { id: 2 },
		fullscreen: 2,
	})
	hyprland.clients = [window]
	hyprland.emit("event")
	assert.equal(fullscreen(), true)

	monitor.specialWorkspace = { id: -98 }
	hyprland.emit("event")
	assert.equal(fullscreen(), false)

	window.workspace = { id: -98 }
	hyprland.emit("event")
	assert.equal(fullscreen(), true)

	window.fullscreen = 0
	hyprland.emit("event")
	assert.equal(fullscreen(), false)

	window.fullscreenClient = 2
	hyprland.emit("event")
	assert.equal(fullscreen(), true)

	window.hidden = true
	hyprland.emit("event")
	assert.equal(fullscreen(), false)

	window.hidden = false
	monitor.name = "HDMI-A-1"
	hyprland.emit("event")
	assert.equal(fullscreen(), true)

	monitor.x = 0
	hyprland.emit("event")
	assert.equal(fullscreen(), false)
	dispose()
	assert.equal(hyprland.listeners.size, 0)
})

test("client dispatches quote the address and report failures with their tag", async (t) => {
	const { module, hyprland } = await load_windowing()
	const logged: unknown[][] = []
	t.mock.method(console, "error", capture_log(logged))
	assert.equal((await module.focus_client(" abc ")).ok, true)
	assert.equal((await module.close_client({ address: "0x12" })).ok, true)
	assert.equal((await module.raise_client({ address: "0x7" })).ok, true)
	assert.equal(
		(
			await module.move_client_to_workspace(
				{
					address: " 34 ",
				},
				5,
			)
		).ok,
		true,
	)
	assert.equal(
		(await module.focus_client_and_toggle_fullscreen({ address: "9" })).ok,
		true,
	)
	assert.deepEqual(hyprland.messages, [
		'dispatch hl.dsp.focus({ window = "address:0xabc" })',
		'dispatch hl.dsp.window.close({ window = "address:0x12" })',
		'dispatch hl.dsp.window.alter_zorder({ mode = "top", window = "address:0x7" })',
		'dispatch hl.dsp.window.move({ workspace = 5, follow = false, window = "address:0x34" })',
		'dispatch hl.dsp.focus({ window = "address:0x9" })',
		'dispatch hl.dsp.window.fullscreen({ window = "address:0x9" })',
	])
	assert.equal(logged.length, 0)

	const missing = await module.focus_client(null)
	assert.equal(missing.ok, false)
	assert.equal(missing.err.message, "Client has no address")

	hyprland.reply = "denied"
	const fullscreen = await module.focus_client_and_toggle_fullscreen({
		address: "9",
	})
	assert.equal(fullscreen.ok, false)
	assert.equal(hyprland.messages.length, 7)
	assert.deepEqual(
		logged.map(([tag, error]) => [tag, (error as Error).message]),
		[
			["windowing.focus: Failed to focus client", "Client has no address"],
			[
				"windowing.focus: Failed to focus client",
				'Hyprland rejected dispatch hl.dsp.focus({ window = "address:0x9" }): denied',
			],
		],
	)

	const closed = await module.close_client("")
	assert.equal(closed.ok, false)
	assert.equal(logged.at(-1)![0], "windowing.close: Failed to close client")
})

test("window helpers report visibility, release and title clients", async () => {
	const { module, app } = await load_windowing()
	const events: string[] = []
	const window = {
		name: "bar",
		visible: false,
		show() {
			this.visible = true
			events.push("show")
		},
		hide() {
			this.visible = false
			events.push("hide")
		},
		set_visible(visible: boolean) {
			events.push(`visible:${visible}`)
		},
		destroy() {
			events.push("destroy")
		},
	}

	const toggled: boolean[] = []
	const stop = module.on_window_toggle("bar", (visible) =>
		toggled.push(visible),
	)
	app.emit("window-toggled", { name: "other" })
	app.emit("window-toggled", window)
	window.visible = true
	app.emit("window-toggled", window)
	stop()
	app.emit("window-toggled", window)
	assert.deepEqual(toggled, [false, true])

	module.schedule_monitor_window_release(null)
	module.schedule_monitor_window_release(window)
	assert.deepEqual(events, ["visible:false", "destroy"])

	const titled = emitter({ fields: { title: "", class: "org.gnome.NAUTILUS" } })
	const title = module.create_client_title_accessor(titled)
	assert.equal(title(), "Nautilus")
	const changes: string[] = []
	const stop_title = title.subscribe(() => changes.push(title.peek()))

	titled.title = "Home"
	titled.emit("notify::title")
	assert.equal(title(), "Home")

	titled.title = ""
	titled.emit("notify::title")
	titled.class = ""
	titled.emit("notify::class")
	assert.equal(title(), "Unknown")
	assert.deepEqual(changes, ["Home", "Nautilus", "Unknown"])
	stop_title()
})
