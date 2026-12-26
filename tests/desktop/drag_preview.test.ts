import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

import {
	has_gtk_test_tools,
	gnim,
	mount,
	create_jsx,
	available,
	xvfb_args,
	noop_timer,
	flush_ticks,
	load_hyprland,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"

const actions = { COPY: 1, MOVE: 2 }
const control_mask = 4

type handler = (...args: any[]) => any

type fake_controller = {
	handlers: Map<string, handler>
	icon?: unknown[]
	modifiers: number
	connect(name: string, callback: handler): void
	fire(name: string, ...args: unknown[]): any
	set_actions(actions: number): void
	actions: number
	set_icon(...args: unknown[]): void
	get_current_event_state(): number
	drag_cancel(): void
	cancels: number
}

async function drag_preview_fixture() {
	const events: unknown[][] = []
	const controllers: fake_controller[] = []
	const icon = { hidden: true }
	const snapshots: { paths: Set<string> }[] = []
	const moves: unknown[] = []
	const selections: string[][] = []
	const composed: unknown[][] = []
	const painted: { widget: unknown; width: number; height: number }[] = []
	let dragged_paths: () => Set<string> = () => new Set()

	const [selected, set_selected] = gnim.createState([
		"/desktop/a",
		"/desktop/b",
	])
	const finishes: number[] = []
	let read_drop: () => Promise<unknown[]> = async () => [{ stream: true }]
	let dropped_paths: string[] = []
	let import_files: (options: unknown) => unknown = () => {}
	let cursor = { x: 0, y: 0 }
	let cursor_reply: () => Promise<string> = async () => JSON.stringify(cursor)
	const watches: { tick: () => void; cancelled: boolean }[] = []

	class Picture {
		paintable: unknown

		set_paintable(value) {
			this.paintable = value
		}

		declare is_visible: unknown

		constructor(props) {
			this.visible = props.visible
		}

		set visible(value) {
			this.is_visible = value
			events.push(["visible", value])
		}

		get visible() {
			return this.is_visible
		}
	}

	class Fixed {
		static $gtype = "GtkFixed"
		declare picture: unknown
		declare coordinates: number[]
		declare controllers: fake_controller[]

		put(picture, x, y) {
			this.picture = picture
			this.coordinates = [x, y]
			events.push(["put", x, y])
		}

		move(picture, x, y) {
			assert.equal(picture, this.picture)
			this.coordinates = [x, y]
			events.push(["move", x, y])
		}

		add_controller(controller) {
			this.controllers ??= []
			this.controllers.push(controller)
		}
	}

	let current_drag: object | null = null
	const make_controller = (): fake_controller => ({
		handlers: new Map(),
		modifiers: 0,
		cancels: 0,
		drag_cancel() {
			this.cancels++
			this.fire("drag-cancel", current_drag, 0)
			this.fire("drag-end", current_drag, false)
		},
		connect(name, callback) {
			this.handlers.set(name, callback)
		},
		fire(name, ...args) {
			const result = this.handlers.get(name)!(this, ...args)
			if (name === "prepare" && result) {
				current_drag = {}
				this.fire("drag-begin", current_drag)
			}
			return result
		},
		actions: 0,
		set_actions(offered) {
			this.actions = offered
		},
		set_icon(...args) {
			this.icon = args
			events.push(["native-icon"])
		},
		get_current_event_state() {
			return this.modifiers
		},
	})

	const gtk = {
		Fixed,
		Picture,
		DragSource: { new: () => make_controller() },
		DropTargetAsync: { new: () => make_controller() },
		EventControllerMotion: class {
			constructor() {
				return make_controller()
			}
		},
		WidgetPaintable: {
			new: (widget) => ({
				get_current_image: () => ({
					get_intrinsic_width: () =>
						widget.intrinsic?.[0] ?? widget.get_width(),
					get_intrinsic_height: () =>
						widget.intrinsic?.[1] ?? widget.get_height(),
					snapshot: (_snapshot, width, height) => {
						events.push(["snapshot"])
						snapshots.push({ paths: dragged_paths() })
						painted.push({ widget, width, height })
					},
				}),
			}),
		},
		Snapshot: class {
			push_opacity(opacity) {
				composed.push(["opacity", opacity])
			}
			save() {}

			translate(point) {
				composed.push(["translate", point.x, point.y])
			}

			restore() {}
			pop() {}

			to_paintable(size) {
				composed.push(["size", size.width, size.height])
				return { preview: true }
			}
		},
	}

	const imports = {
		ags: {
			...gnim,
		},
		"ags/gtk4": {
			Gtk: gtk,
			Gdk: {
				DragAction: actions,
				ModifierType: { CONTROL_MASK: control_mask },
				ContentFormats: {
					new_for_gtype: () => ({ union: () => ({}) }),
					new: () => ({}),
				},
				FileList: { $gtype: 1 },
			},
		},
		"ags/gtk4/jsx-runtime": {
			...create_jsx((type, props) => new type(props)),
		},
		"$lib/time": {
			timeout: noop_timer,
			interval: (_ms: number, tick: () => void) => {
				const watch = { tick, cancelled: false }
				watches.push(watch)
				return {
					cancel: () => {
						watch.cancelled = true
					},
				}
			},
		},
		"$lib/hyprland": await load_hyprland({
			hyprland: { message_async: () => cursor_reply() },
		}),
		"gi://Gio": { default: { Cancellable: class {} } },
		"gi://GLib": { default: { PRIORITY_DEFAULT: 0 } },
		"gi://Graphene": {
			default: {
				Point: class {
					constructor(props) {
						Object.assign(this, props)
					}
				},
				Size: class {
					constructor(props) {
						Object.assign(this, props)
					}
				},
			},
		},
		"$lib/textures": { blank_texture: () => icon },
		"$lib/gtk": { held: (state: number, mask: number) => (state & mask) !== 0 },
		"$shell/options": { default: { desktop: { enabled: () => true } } },
		"./file_operations": {
			uri_read_timeout_ms: 30_000,
			uri_list: "text/uri-list",
			build_file_content_provider: (paths) => paths,
			read_file_text: async () => result.ok(""),
			uri_list_paths: () => dropped_paths,
		},
		"./desktop_model": {
			desktop_interaction: {
				selected,
				select: (paths) => {
					set_selected(paths)
					selections.push(paths)
				},
				redraw() {},
			},
			import_files_to_desktop: (options) => import_files(options),
			monitor_of_desktop_path: (path: string) =>
				path.startsWith("/desktop/") ? "a" : null,
			move_desktop_files: (move) => moves.push(move),
		},
		"./grid_geometry": { nearest_slot_index_for_point: (x, y) => [x, y] },
	}

	const namespace = await load_module("widget/Desktop/DragAndDrop.tsx", imports)
	const add_monitor = (id) => {
		const widgets = new Map<string, unknown>()
		const [grid, set_grid] = gnim.createState({ id, metrics: {} })
		const widget = {
			translate_coordinates: (anchor, _x, _y) => [
				true,
				anchor === widget ? 0 : 50,
				0,
			],
			get_width: () => 40,
			get_height: () => 30,
			add_controller: (controller) => controllers.push(controller),
		}
		const { tree, dispose } = mount(() => {
			const drag = namespace.create_desktop_drag_controller(grid, widgets)
			const unsubscribe_paths = drag.dragged_paths.subscribe(() => {})
			gnim.onCleanup(unsubscribe_paths)
			const target = new Fixed()
			drag.attach_target(target)
			const layer = namespace.DragLayer({ drag })
			return { drag, target, layer }
		})
		const { drag, target, layer } = tree
		if (id === "a") dragged_paths = () => drag.dragged_paths.peek()
		const source_mount = mount(() => {
			drag.attach_source(widget, "/desktop/a", () => {})
		})
		return {
			drag,
			set_grid,
			widgets,
			layer,
			widget,
			release_source: source_mount.dispose,
			remove: () => {
				source_mount.dispose()
				dispose()
			},
			source: controllers.at(-1)!,
			motion: target.controllers[0],
			target: target.controllers[1],
		}
	}

	const drop = {
		get_drag: () => current_drag,
		get_actions: () => 3,
		read_async: () => read_drop(),
		finish: (action) => finishes.push(action),
	}
	return {
		add_monitor,
		select: set_selected,
		composed,
		painted,
		events,
		snapshots,
		moves,
		selections,
		selected,
		icon,
		drop,
		finishes,
		set_dropped_paths: (paths: string[]) => {
			dropped_paths = paths
		},
		set_read_drop: (fn: () => Promise<unknown[]>) => {
			read_drop = fn
		},
		set_import_files: (fn: typeof import_files) => {
			import_files = fn
		},
		move_cursor: (x: number, y: number) => {
			cursor = { x, y }
		},
		set_cursor_reply: (fn: () => Promise<string>) => {
			cursor_reply = fn
		},
		watches,
		tick: async () => {
			for (const watch of watches) if (!watch.cancelled) watch.tick()
			await flush_ticks()
		},
	}
}

test("a drag that leaves the desktop without a leave event hides its ghost and stops polling", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 11, 7)
	a.target.fire("drag-motion", fixture.drop, 210, 120)
	assert.equal(a.drag.hovered.peek(), true)
	assert.equal(fixture.watches.length, 1)

	await fixture.tick()
	fixture.move_cursor(5, 5)
	a.target.fire("drag-motion", fixture.drop, 215, 125)
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), true)

	fixture.move_cursor(900, 40)
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), false)
	assert.equal(fixture.watches[0].cancelled, true)

	a.target.fire("drag-motion", fixture.drop, 220, 130)
	assert.equal(a.drag.hovered.peek(), true)
	assert.equal(fixture.watches.length, 2)

	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	assert.equal(fixture.watches[1].cancelled, true)
})

test("the controller registers source widgets in the grid map and releases them", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	assert.equal(a.widgets.get("/desktop/a"), a.widget)

	const replacement = { ...a.widget }
	const { dispose } = mount(() =>
		a.drag.attach_source(replacement, "/desktop/a", () => {}),
	)
	a.release_source()
	assert.equal(a.widgets.get("/desktop/a"), replacement)

	a.remove()
	dispose()
	assert.equal(a.widgets.has("/desktop/a"), false)
})

test("plain motion back on the desktop cancels a drag that was lost over another window", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 11, 7)
	a.target.fire("drag-motion", fixture.drop, 210, 120)
	a.motion.fire("motion", 210, 120)
	assert.equal(a.source.cancels, 0)

	await fixture.tick()
	fixture.move_cursor(900, 40)
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), false)

	a.motion.fire("motion", 300, 200)
	assert.equal(a.source.cancels, 1)
	assert.equal(a.drag.dragged_paths.peek().size, 0)

	a.motion.fire("motion", 310, 210)
	assert.equal(a.source.cancels, 1)
})

test("a drag lost over another monitor's window clears hover everywhere and cancels from any desktop", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	a.source.fire("prepare", 11, 7)
	a.target.fire("drag-motion", fixture.drop, 210, 120)
	b.target.fire("drag-motion", fixture.drop, 30, 40)
	assert.equal(a.drag.hovered.peek(), true)
	assert.equal(b.drag.hovered.peek(), true)
	assert.equal(fixture.watches.length, 1)

	await fixture.tick()
	fixture.move_cursor(900, 40)
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), false)
	assert.equal(b.drag.hovered.peek(), false)
	assert.equal(b.layer.picture.visible, false)
	assert.equal(fixture.watches[0].cancelled, true)

	b.motion.fire("motion", 300, 200)
	assert.equal(a.source.cancels, 1)
	assert.equal(a.drag.dragged_paths.peek().size, 0)
	assert.equal(fixture.watches.length, 1)
})

test("a normal drop moves the icons, never cancels and stops polling", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 1, 1)
	a.target.fire("drag-motion", fixture.drop, 30, 40)
	await fixture.tick()

	fixture.move_cursor(5, 5)
	a.target.fire("drag-motion", fixture.drop, 35, 45)
	await fixture.tick()
	fixture.set_dropped_paths(["/desktop/a", "/desktop/b"])
	assert.equal(a.target.fire("drop", fixture.drop, 70, 80), true)

	await flush_ticks()
	a.source.fire("drag-end", fixture.drop.get_drag(), true)
	assert.deepEqual(fixture.finishes, [actions.MOVE])
	assert.deepEqual(
		fixture.moves.map((move: any) => move.slot),
		[[70, 80]],
	)
	assert.equal(a.source.cancels, 0)
	assert.deepEqual(
		fixture.watches.map((watch) => watch.cancelled),
		[true],
	)

	a.motion.fire("motion", 10, 10)
	assert.equal(a.source.cancels, 0)
})

test("polling stops on drag-cancel, drag-end and when a new drag replaces an unfinished one", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 1, 1)
	a.target.fire("drag-motion", fixture.drop, 30, 40)
	a.source.fire("drag-cancel", fixture.drop.get_drag())
	assert.equal(fixture.watches[0].cancelled, true)

	a.target.fire("drag-motion", fixture.drop, 31, 41)
	assert.equal(fixture.watches.length, 1)

	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	a.source.fire("prepare", 1, 1)
	a.target.fire("drag-motion", fixture.drop, 30, 40)
	assert.equal(fixture.watches[1].cancelled, false)

	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	assert.equal(fixture.watches[1].cancelled, true)

	a.source.fire("prepare", 1, 1)
	a.target.fire("drag-motion", fixture.drop, 30, 40)
	a.source.fire("prepare", 1, 1)
	assert.equal(fixture.watches[2].cancelled, true)

	a.target.fire("drag-motion", fixture.drop, 30, 40)
	assert.equal(fixture.watches.length, 4)
	assert.equal(fixture.watches[3].cancelled, false)
})

test("cursor read failures are logged once per drag and polling keeps detecting a lost drag", async (t) => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const failure = new Error("hyprland socket busy")
	fixture.set_cursor_reply(async () => {
		throw failure
	})
	const logged = await drop_logging(t, async () => {
		a.source.fire("prepare", 1, 1)
		a.target.fire("drag-motion", fixture.drop, 30, 40)
		await fixture.tick()
		await fixture.tick()
		await fixture.tick()
	})
	assert.deepEqual(logged, [["desktop.drag: Failed to read cursor", failure]])
	assert.equal(fixture.watches[0].cancelled, false)
	assert.equal(a.drag.hovered.peek(), true)

	fixture.set_cursor_reply(async () => JSON.stringify({ x: 1, y: 1 }))
	await fixture.tick()
	fixture.set_cursor_reply(async () => JSON.stringify({ x: 900, y: 40 }))
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), false)
	assert.equal(fixture.watches[0].cancelled, true)

	a.motion.fire("motion", 10, 10)
	assert.equal(a.source.cancels, 1)

	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	fixture.set_cursor_reply(async () => "not json")
	const next = await drop_logging(t, async () => {
		a.source.fire("prepare", 1, 1)
		a.target.fire("drag-motion", fixture.drop, 30, 40)
		await fixture.tick()
		await fixture.tick()
	})
	assert.equal(next.length, 1)
	assert.equal(next[0][0], "desktop.drag: Failed to read cursor")
	assert.equal(fixture.watches[1].cancelled, false)
})

test("clearing hover on a lost drag or drag-cancel leaves shared dragged paths untouched", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	a.source.fire("prepare", 1, 1)
	const paths = a.drag.dragged_paths.peek()
	assert.deepEqual([...paths], ["/desktop/a", "/desktop/b"])
	assert.equal(b.drag.dragged_paths.peek(), paths)
	let notified = 0
	const unsubscribe = a.drag.dragged_paths.subscribe(() => notified++)

	a.target.fire("drag-motion", fixture.drop, 30, 40)
	b.target.fire("drag-motion", fixture.drop, 30, 40)
	await fixture.tick()
	fixture.move_cursor(900, 40)
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), false)
	assert.equal(b.drag.hovered.peek(), false)
	assert.equal(a.drag.dragged_paths.peek(), paths)

	b.target.fire("drag-motion", fixture.drop, 31, 41)
	assert.equal(b.drag.hovered.peek(), true)

	a.source.fire("drag-cancel", fixture.drop.get_drag())
	assert.equal(b.drag.hovered.peek(), false)
	assert.equal(b.layer.picture.visible, false)
	assert.equal(a.drag.dragged_paths.peek(), paths)
	assert.equal(notified, 0)
	assert.deepEqual([...paths], ["/desktop/a", "/desktop/b"])
	unsubscribe()
	a.source.fire("drag-end", fixture.drop.get_drag(), false)
})

test("a lost hover leaves the drag anchor and source intact for a cross-monitor release", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	fixture.select(["/desktop/b", "/desktop/a"])
	a.source.fire("prepare", 1, 1)
	a.target.fire("drag-motion", fixture.drop, 30, 40)
	await fixture.tick()
	fixture.move_cursor(900, 40)
	await fixture.tick()
	assert.equal(a.drag.hovered.peek(), false)
	assert.deepEqual(
		[...a.drag.dragged_paths.peek()],
		["/desktop/b", "/desktop/a"],
	)

	b.target.fire("drag-enter", fixture.drop, 40, 50)
	a.source.fire("drag-end", fixture.drop.get_drag(), true)
	assert.deepEqual(fixture.moves, [
		{
			to: "b",
			paths: ["/desktop/b", "/desktop/a"],
			slot: [40, 50],
			anchor: "/desktop/a",
		},
	])
})

test("prepare snapshots before active drag, hides the native icon and waits for motion", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.target.fire("drag-motion", fixture.drop, 400, 250)
	a.source.fire("prepare", 11, 7)
	assert.deepEqual(
		fixture.snapshots.map((item) => [...item.paths]),
		[[]],
	)
	assert.deepEqual(a.source.icon, [fixture.icon, 0, 0])
	assert.equal(a.layer.picture.visible, false)
	assert.equal(a.target.fire("drag-enter", fixture.drop, 0, 0), actions.MOVE)
	assert.equal(a.layer.picture.visible, false)
	assert.equal(
		a.target.fire("drag-motion", fixture.drop, 210, 120),
		actions.MOVE,
	)
	assert.deepEqual(a.layer.coordinates, [199, 113])
	assert.equal(a.layer.picture.visible, true)
	assert.deepEqual(fixture.events.slice(-2), [
		["move", 199, 113],
		["visible", true],
	])
	a.remove()
})

test("end and cancel hide the ghost without leave; a new session cannot use old coordinates", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 9, 5)
	a.target.fire("drag-motion", fixture.drop, 180, 90)
	assert.equal(a.layer.picture.visible, true)

	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	assert.equal(a.layer.picture.paintable, null)
	assert.equal(a.layer.picture.visible, false)

	a.source.fire("prepare", 9, 5)
	assert.equal(a.layer.picture.visible, false)

	a.target.fire("drag-enter", fixture.drop, 0, 0)
	assert.equal(a.layer.picture.visible, false)
	a.target.fire("drag-motion", fixture.drop, 0, 0)
	assert.deepEqual(a.layer.coordinates, [-9, -5])
	assert.equal(a.layer.picture.visible, true)

	a.source.fire("drag-cancel", fixture.drop.get_drag())
	assert.equal(a.layer.picture.visible, false)
	assert.equal(a.drag.hovered.peek(), false)
	assert.deepEqual(
		[...a.drag.dragged_paths.peek()],
		["/desktop/a", "/desktop/b"],
	)

	a.source.fire("prepare", 9, 5)
	assert.equal(a.layer.picture.visible, false)

	a.target.fire("drag-enter", fixture.drop, 0, 0)
	assert.equal(a.layer.picture.visible, false)
	a.target.fire("drag-motion", fixture.drop, 75, 55)
	assert.deepEqual(a.layer.coordinates, [66, 50])
	assert.equal(a.layer.picture.visible, true)
})

test("a new drag invalidates stale hover on every monitor before publishing its preview", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	a.source.fire("prepare", 6, 4)
	b.target.fire("drag-motion", fixture.drop, 320, 160)
	assert.equal(b.layer.picture.visible, true)

	a.source.fire("drag-cancel", fixture.drop.get_drag())
	assert.equal(b.layer.picture.visible, false)
	assert.equal(b.drag.hovered.peek(), false)

	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	assert.equal(b.layer.picture.visible, false)

	b.target.fire("drag-motion", fixture.drop, 321, 161)
	let preview_published = 0
	const unsubscribe = a.drag.preview.subscribe(() => {
		if (!a.drag.preview.peek()) return
		preview_published++
		assert.equal(a.drag.hovered.peek(), false)
		assert.equal(b.drag.hovered.peek(), false)
		assert.equal(b.layer.picture.visible, false)
	})
	try {
		a.source.fire("prepare", 6, 4)
	} finally {
		unsubscribe()
	}
	assert.equal(preview_published, 1)
	assert.equal(b.drag.hovered.peek(), false)
	assert.equal(b.layer.picture.visible, false)

	b.target.fire("drag-enter", fixture.drop, 0, 0)
	assert.equal(b.layer.picture.visible, false)
	b.target.fire("drag-motion", fixture.drop, 110, 80)
	assert.deepEqual(b.layer.coordinates, [104, 76])
	assert.equal(b.layer.picture.visible, true)
})

test("enter retains cross-monitor fallback coordinates without showing the ghost", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	a.source.fire("prepare", 6, 4)
	assert.equal(b.target.fire("drag-enter", fixture.drop, 72, 38), actions.MOVE)
	assert.equal(b.layer.picture.visible, false)

	a.source.fire("drag-end", fixture.drop.get_drag(), true)
	assert.deepEqual(fixture.moves, [
		{
			to: "b",
			paths: ["/desktop/a", "/desktop/b"],
			slot: [72, 38],
			anchor: "/desktop/a",
		},
	])
})

test(
	"native DragLayer first painted frame has no origin ghost and motion uses scrolled content bounds",
	{
		skip: !has_gtk_test_tools() || !available("ags"),
	},
	() => {
		const stage = mkdtempSync(join(tmpdir(), "ags-drag-preview-"))
		try {
			const entry = join(stage, "drag-preview.tsx")
			const output = join(stage, "drag-preview")
			const boundary = join(stage, "boundary.ts")
			cpSync(
				new URL("../../widget/Desktop/DragAndDrop.tsx", import.meta.url),
				join(stage, "DragAndDrop.tsx"),
			)
			writeFileSync(boundary, drag_boundary)
			for (const name of ["file_operations", "desktop_model", "grid_geometry"])
				writeFileSync(join(stage, `${name}.ts`), 'export * from "./boundary"')
			writeFileSync(
				entry,
				`import { createRoot, createState, onCleanup } from "ags"
import { Gtk, Gdk } from "ags/gtk4"
import GLib from "gi://GLib"
import Gsk from "gi://Gsk"
import { DragLayer } from "./DragAndDrop"
Gtk.init()
function check(condition, message) { if (!condition) throw new Error(message) }
function frame(window) {
	const clock = window.get_frame_clock()
	const loop = new GLib.MainLoop(null, false)
	let painted = false
	const signal = clock.connect("after-paint", () => { painted = true; loop.quit() })
	let deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => { deadline = 0; loop.quit(); return GLib.SOURCE_REMOVE })
	window.queue_draw()
	loop.run()
	clock.disconnect(signal)
	if (deadline) GLib.Source.remove(deadline)
	check(painted, "native frame was not painted")
}
function bounds(child, parent) {
	const [ok, rect] = child.compute_bounds(parent)
	check(ok, "native widget has no bounds")
	return [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height]
}
function nodes(widget) {
	const snapshot = new Gtk.Snapshot()
	Gtk.WidgetPaintable.new(widget).snapshot(snapshot, widget.get_width(), widget.get_height())
	const node = snapshot.to_node()
	let count = 0
	function visit(current) {
		if (!current) return
		if (current.get_node_type() === Gsk.RenderNodeType.TEXTURE_NODE) count++
		if (typeof current.get_n_children === "function")
			for (let i = 0; i < current.get_n_children(); i++) visit(current.get_child(i))
		else if (typeof current.get_child === "function") visit(current.get_child())
	}
	visit(node)
	return count
}
let dispose, set_preview, set_position, set_hovered
const layer_widget = createRoot(stop => {
	dispose = stop
	const [preview, update_preview] = createState(null)
	const [position, update_position] = createState({ x: 0, y: 0 })
	const [hovered, update_hovered] = createState(false)
	set_preview = update_preview
	set_position = update_position
	set_hovered = update_hovered
	return DragLayer({ drag: { preview, position, hovered } })
})
const window = new Gtk.Window({ defaultWidth: 360, defaultHeight: 220 })
const scroll = new Gtk.ScrolledWindow()
const overlay = new Gtk.Overlay()
const content = new Gtk.Fixed({ widthRequest: 600, heightRequest: 500 })
const source_a = new Gtk.Label({ label: "A", widthRequest: 40, heightRequest: 32 })
const source_b = new Gtk.Label({ label: "B", widthRequest: 40, heightRequest: 32 })
content.put(source_a, 100, 90)
content.put(source_b, 160, 90)
overlay.set_child(content)
overlay.add_overlay(layer_widget)
scroll.set_child(overlay)
window.set_child(scroll)
window.present()
frame(window)
scroll.get_hadjustment().set_value(80)
scroll.get_vadjustment().set_value(60)
frame(window)
const sources_before = [bounds(source_a, content), bounds(source_b, content)]
const bytes = new GLib.Bytes(new Uint8Array(40 * 32 * 4).fill(255))
const paintable = Gdk.MemoryTexture.new(40, 32, Gdk.MemoryFormat.R8G8B8A8, bytes, 40 * 4)
const ghost = { paintable, width: 40, height: 32, hotspot_x: 11, hotspot_y: 7 }
const picture = layer_widget.get_first_child()
set_preview(ghost)
frame(window)
const prepare = { visible: picture.get_visible(), nodes: nodes(layer_widget) }
set_hovered(false)
frame(window)
const enter = { visible: picture.get_visible(), nodes: nodes(layer_widget) }
set_position({ x: 210, y: 120 })
set_hovered(true)
frame(window)
const motion = { visible: picture.get_visible(), nodes: nodes(layer_widget),
	content: bounds(picture, content), window: bounds(picture, window),
	adjustment: [scroll.get_hadjustment().get_value(), scroll.get_vadjustment().get_value()] }
const sources_after = [bounds(source_a, content), bounds(source_b, content)]
set_hovered(false)
set_preview(null)
frame(window)
const end = { visible: picture.get_visible(), nodes: nodes(layer_widget) }
set_preview(ghost)
frame(window)
const restart = { visible: picture.get_visible(), nodes: nodes(layer_widget) }
set_position({ x: 0, y: 0 })
set_hovered(true)
frame(window)
const zero = { visible: picture.get_visible(), content: bounds(picture, content) }
print(JSON.stringify({ prepare, enter, motion, end, restart, zero, sources_before, sources_after }))
window.destroy()
dispose()
`,
			)

			const root = fileURLToPath(new URL("../../", import.meta.url))
			const bundle = spawnSync(
				"ags",
				[
					"bundle",
					entry,
					output,
					"-g",
					"4",
					"-r",
					root,
					...[
						"$lib/time",
						"$lib/hyprland",
						"$lib/textures",
						"$shell/options",
					].flatMap((name) => ["--alias", `${name}=${boundary}`]),
				],
				{
					encoding: "utf8",
					timeout: 60000,
				},
			)
			assert.equal(bundle.status, 0, bundle.stderr || bundle.stdout)

			const run = spawnSync("xvfb-run", xvfb_args(output), {
				encoding: "utf8",
				timeout: 30000,
				env: { ...process.env, GTK_A11Y: "none", XDG_RUNTIME_DIR: stage },
			})
			assert.equal(run.status, 0, run.stderr || run.error?.message)
			assert.doesNotMatch(run.stderr, /Gtk-(?:WARNING|CRITICAL)|Gjs-CRITICAL/)

			const report = JSON.parse(run.stdout.trim())
			assert.deepEqual(report.prepare, { visible: false, nodes: 0 })
			assert.deepEqual(report.enter, { visible: false, nodes: 0 })
			assert.equal(report.motion.visible, true)
			assert.ok(report.motion.nodes > 0, JSON.stringify(report))
			assert.deepEqual(report.motion.content.slice(0, 2), [199, 113])
			assert.deepEqual(report.motion.window.slice(0, 2), [119, 53])
			assert.deepEqual(report.motion.adjustment, [80, 60])
			assert.deepEqual(report.sources_after, report.sources_before)
			assert.deepEqual(report.end, { visible: false, nodes: 0 })
			assert.deepEqual(report.restart, { visible: false, nodes: 0 })
			assert.equal(report.zero.visible, true)
			assert.deepEqual(report.zero.content.slice(0, 2), [-11, -7])
			console.log(JSON.stringify(report))
		} finally {
			rmSync(stage, { recursive: true, force: true })
		}
	},
)

const drag_boundary = `
const unavailable = () => { throw new Error("Unused drag boundary") }
export const interval = unavailable, timeout = unavailable, hyprland_query = unavailable
export const blank_texture = unavailable
export const uri_read_timeout_ms = 30000, uri_list = "text/uri-list"
export const build_file_content_provider = unavailable, read_file_text = unavailable, uri_list_paths = unavailable
export const desktop_interaction = unavailable, import_files_to_desktop = unavailable
export const monitor_of_desktop_path = unavailable, move_desktop_files = unavailable
export const nearest_slot_index_for_point = unavailable
export default { desktop: { enabled: () => true } }
`

async function drop_logging(t: TestContext, run: () => unknown) {
	const logged: unknown[][] = []
	const capture = t.mock.method(console, "error", (...args) => {
		if (String(args[0]).startsWith("desktop.")) logged.push(args)
	})

	try {
		await run()
		await flush_ticks()
	} finally {
		capture.mock.restore()
	}
	return logged
}

test("drop without a URI stream is refused with the reason", async (t) => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	fixture.set_read_drop(async () => [null])
	const logged = await drop_logging(t, () =>
		assert.equal(a.target.fire("drop", fixture.drop, 10, 10), true),
	)
	assert.deepEqual(fixture.finishes, [0])
	assert.equal(logged.length, 1)
	assert.equal(logged[0][0], "desktop.drop: Failed to complete drop")
	assert.equal(
		(logged[0][1] as Error).message,
		"Drop provided no file URI list",
	)
})

test("drop read failure is refused with the read error", async (t) => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const failure = new Error("drop source vanished")
	fixture.set_read_drop(async () => {
		throw failure
	})
	const logged = await drop_logging(t, () =>
		a.target.fire("drop", fixture.drop, 10, 10),
	)
	assert.deepEqual(fixture.finishes, [0])
	assert.deepEqual(logged, [["desktop.drop: Failed to complete drop", failure]])
})

test("an import that throws still finishes the drop and logs the failure", async (t) => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const failure = new Error("copy exploded")
	fixture.set_dropped_paths(["/home/user/photo.png"])
	fixture.set_import_files(async () => {
		throw failure
	})
	const logged = await drop_logging(t, () =>
		a.target.fire("drop", fixture.drop, 10, 10),
	)
	assert.deepEqual(fixture.finishes, [0])
	assert.deepEqual(logged, [["desktop.drop: Failed to complete drop", failure]])
})

test("drop with no local files is refused without a failure", async (t) => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const logged = await drop_logging(t, () =>
		a.target.fire("drop", fixture.drop, 10, 10),
	)
	assert.deepEqual(fixture.finishes, [0])
	assert.deepEqual(logged, [["desktop.drop: Drop contains no local files"]])
})

function offered_action(
	monitor: ReturnType<
		Awaited<ReturnType<typeof drag_preview_fixture>>["add_monitor"]
	>,
	offered: number,
	control: boolean,
	drag: object | null = null,
) {
	monitor.target.modifiers = control ? control_mask : 0
	return monitor.target.fire(
		"drag-motion",
		{ get_actions: () => offered, get_drag: () => drag },
		5,
		5,
	)
}

test("external drops prefer MOVE unless Ctrl requests offered COPY", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const both = actions.MOVE | actions.COPY
	assert.equal(offered_action(a, both, false), actions.MOVE)
	assert.equal(offered_action(a, both, true), actions.COPY)
	assert.equal(offered_action(a, actions.COPY, false), actions.COPY)
	assert.equal(offered_action(a, actions.COPY, true), actions.COPY)
	assert.equal(offered_action(a, actions.MOVE, true), actions.MOVE)
	assert.equal(offered_action(a, 0, false), 0)

	a.target.modifiers = control_mask
	const rejected = { ...fixture.drop, get_actions: () => 0 }
	assert.equal(a.target.fire("drop", rejected, 5, 5), false)
})

test("Ctrl held as a desktop drag starts offers only a copy", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 1, 1)
	assert.equal(a.source.actions, actions.MOVE | actions.COPY)

	a.source.modifiers = control_mask
	a.source.fire("prepare", 1, 1)
	assert.equal(a.source.actions, actions.COPY)
	assert.equal(
		offered_action(a, actions.COPY, true, fixture.drop.get_drag()),
		actions.COPY,
	)
})

test("internal desktop icon placement stays MOVE with Ctrl held", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 1, 1)
	const drag = fixture.drop.get_drag()
	const both = actions.MOVE | actions.COPY
	assert.equal(offered_action(a, both, false, drag), actions.MOVE)
	assert.equal(offered_action(a, both, true, drag), actions.MOVE)
	assert.equal(offered_action(a, actions.MOVE, true, drag), actions.MOVE)
	assert.equal(offered_action(a, actions.COPY, true, drag), actions.COPY)
	assert.equal(offered_action(a, both, true, {}), actions.COPY)
})

test("Ctrl copies an external drop before plain motion cancels a lost desktop drag", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 11, 7)
	a.target.fire("drag-motion", fixture.drop, 210, 120)
	await fixture.tick()
	fixture.move_cursor(900, 40)
	await fixture.tick()
	assert.equal(fixture.watches[0].cancelled, true)
	assert.equal(a.source.cancels, 0)

	const external = { ...fixture.drop, get_drag: () => null }
	const paths = ["/home/user/photo.png"]
	const imports: unknown[] = []
	fixture.set_dropped_paths(paths)
	fixture.set_import_files((options) => {
		imports.push(options)
		return { created_paths: ["/desktop/photo.png"], failures: [] }
	})
	a.target.modifiers = control_mask
	assert.equal(a.target.fire("drag-enter", external, 5, 5), actions.COPY)
	assert.equal(a.target.fire("drag-motion", external, 5, 5), actions.COPY)
	assert.equal(a.target.fire("drop", external, 5, 5), true)
	await flush_ticks()
	assert.deepEqual(imports, [
		{ paths, to: "a", operation: "copy", point: { x: 5, y: 5 } },
	])
	assert.deepEqual(fixture.finishes, [actions.COPY])
})

test("a group preview spans every selected icon and keeps the grab point under the cursor", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const disposers: (() => void)[] = []
	const place = (
		path: string,
		offset: [boolean, number, number],
		size: [number, number],
		intrinsic?: [number, number],
	) => {
		const widget = {
			intrinsic,
			translate_coordinates: () => offset,
			get_width: () => size[0],
			get_height: () => size[1],
			add_controller: () => {},
		}
		const { dispose } = mount(() =>
			a.drag.attach_source(widget, path, () => {}),
		)
		disposers.push(dispose)
		return widget
	}

	const b = place("/desktop/b", [true, -30, -20], [25, 10], [0, -1])
	const c = place("/desktop/c", [false, 0, 0], [99, 99])
	const d = place("/desktop/d", [true, 10, 10], [5, 5], [60, 45])
	fixture.select([
		"/desktop/a",
		"/desktop/b",
		"/desktop/c",
		"/desktop/d",
		"/gone",
	])
	a.source.fire("prepare", 11, 7)
	assert.deepEqual(fixture.painted, [
		{ widget: a.widget, width: 40, height: 30 },
		{ widget: b, width: 25, height: 10 },
		{ widget: d, width: 60, height: 45 },
	])
	assert.equal(
		fixture.painted.some((item) => item.widget === c),
		false,
	)
	assert.deepEqual(fixture.composed, [
		["opacity", 0.9],
		["translate", 30, 20],
		["translate", 0, 0],
		["translate", 40, 30],
		["size", 100, 75],
	])

	a.target.fire("drag-motion", fixture.drop, 100, 100)
	assert.deepEqual(a.layer.coordinates, [59, 73])
	assert.equal(a.layer.picture.widthRequest, 100)
	assert.equal(a.layer.picture.heightRequest, 75)
	for (const dispose of disposers) dispose()
})

test("a cross-monitor drag-end moves once, only for a live unhandled hover", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	const drag = (end: () => void) => {
		a.source.fire("prepare", 1, 1)
		end()
		a.source.fire("drag-end", fixture.drop.get_drag(), true)
	}

	drag(() => {
		b.target.fire("drag-motion", fixture.drop, 30, 40)
		a.source.fire("drag-cancel", fixture.drop.get_drag())
	})
	drag(() => {})

	drag(() => {
		b.target.fire("drag-motion", fixture.drop, 30, 40)
		b.target.fire("drag-leave")
		assert.equal(b.drag.hovered.peek(), false)
	})
	drag(() => {
		b.target.fire("drag-motion", fixture.drop, 30, 40)
		a.target.fire("drag-leave")
	})

	a.source.fire("prepare", 1, 1)
	b.target.fire("drag-motion", fixture.drop, 50, 60)
	a.source.fire("drag-end", fixture.drop.get_drag(), false)
	assert.deepEqual(fixture.moves, [
		{
			to: "b",
			paths: ["/desktop/a", "/desktop/b"],
			slot: [30, 40],
			anchor: "/desktop/a",
		},
	])
})

test("removing a hovered desktop mid-drag leaves moves and selection untouched", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	a.source.fire("prepare", 1, 1)
	assert.equal(b.target.fire("drag-enter", fixture.drop, 50, 60), actions.MOVE)
	const selected = fixture.selected()
	const selections = fixture.selections.length

	b.remove()
	a.source.fire("drag-end", fixture.drop.get_drag(), true)
	assert.deepEqual(fixture.moves, [])
	assert.equal(fixture.selected(), selected)
	assert.equal(fixture.selections.length, selections)
})

test("an internal drop on another monitor is handled there and not repeated at drag-end", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const b = fixture.add_monitor("b")
	a.source.fire("prepare", 1, 1)
	b.target.fire("drag-motion", fixture.drop, 30, 40)
	fixture.set_dropped_paths(["/desktop/a", "/desktop/b", "/desktop/a"])
	assert.equal(b.target.fire("drop", fixture.drop, 70, 80), true)

	await flush_ticks()
	a.source.fire("drag-end", fixture.drop.get_drag(), true)
	assert.deepEqual(fixture.finishes, [actions.MOVE])

	a.source.fire("prepare", 1, 1)
	b.target.fire("drag-motion", fixture.drop, 90, 95)
	a.source.fire("drag-end", fixture.drop.get_drag(), true)
	assert.deepEqual(
		fixture.moves.map((move: any) => move.slot),
		[
			[70, 80],
			[90, 95],
		],
	)
	assert.deepEqual(fixture.moves[0], {
		to: "b",
		paths: ["/desktop/a", "/desktop/b"],
		slot: [70, 80],
		anchor: "/desktop/a",
	})
})

test("late drag-end and drag-cancel signals leave the replacement drag and preview active", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 1, 1)
	const first = fixture.drop.get_drag()
	a.source.fire("prepare", 2, 2)
	assert.notEqual(fixture.drop.get_drag(), first)

	a.target.fire("drag-motion", fixture.drop, 30, 40)
	const paths = a.drag.dragged_paths.peek()
	assert.deepEqual([...paths], ["/desktop/a", "/desktop/b"])
	const preview = a.drag.preview.peek()
	assert.ok(preview)

	a.source.fire("drag-end", first, false)
	assert.equal(a.drag.dragged_paths.peek(), paths)
	assert.equal(a.source.fire("drag-cancel", first, 0), false)
	assert.equal(a.drag.preview.peek(), preview)
	assert.equal(a.layer.picture.visible, true)
})

test("a desktop accepts drops only once its monitor has a grid", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	const files = {
		...fixture.drop,
		get_formats: () => ({
			contain_gtype: () => true,
			contain_mime_type: () => false,
		}),
	}
	a.set_grid({ id: "monitor:default", metrics: null })
	assert.equal(a.target.fire("accept", files), false)

	a.set_grid({ id: "a", metrics: {} })
	assert.equal(a.target.fire("accept", files), true)
})

test("a late drop cannot move a replacement drag", async () => {
	const fixture = await drag_preview_fixture()
	const a = fixture.add_monitor("a")
	a.source.fire("prepare", 1, 1)
	fixture.set_dropped_paths(["/desktop/a"])
	a.target.fire("drop", fixture.drop, 10, 10)
	a.source.fire("prepare", 1, 1)
	await flush_ticks()
	assert.deepEqual(fixture.finishes, [0])
	assert.deepEqual(fixture.moves, [])
	assert.ok(a.drag.preview.peek())
})
