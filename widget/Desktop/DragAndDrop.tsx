import { type Accessor, createComputed, createState, onCleanup } from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Graphene from "gi://Graphene"

import { interval, timeout, type timer } from "$lib/time"
import { hyprland_query, type query_reply } from "$lib/hyprland"
import {
	attempt_async,
	err,
	guard_async,
	log_error,
	ok,
	type result,
} from "$lib/result"
import { blank_texture } from "$lib/textures"
import { held } from "$lib/gtk"

import options from "$shell/options"

import {
	build_file_content_provider,
	read_file_text,
	uri_list,
	uri_read_timeout_ms,
	uri_list_paths,
} from "./file_operations"
import {
	desktop_interaction,
	import_files_to_desktop,
	monitor_of_desktop_path,
	move_desktop_files,
	type desktop_grid_data,
} from "./desktop_model"
import { nearest_slot_index_for_point } from "./grid_geometry"

const { DragAction, ModifierType } = Gdk
const cursor_poll_ms = 150

type drag_state = {
	paths: string[]
	anchor: string
	source: string
}

type drag_preview = {
	paintable: Gdk.Paintable
	hotspot_x: number
	hotspot_y: number
	width: number
	height: number
}

type hover = {
	monitor_id: string
	x: number
	y: number
}

type preview_item = {
	paintable: Gdk.Paintable
	x: number
	y: number
	width: number
	height: number
}

type drag_session = {
	drag: Gdk.Drag | null
	outcome: "pending" | "handled" | "canceled"
	hover: hover | null
}

const [active_drag, set_active_drag] = createState<drag_state | null>(null)
const empty_paths = new Set<string>()
const dragged_paths = createComputed(() => {
	const state = active_drag()
	return state ? new Set(state.paths) : empty_paths
})
const [drag_preview, set_drag_preview] = createState<drag_preview | null>(null)
const [hover_reset, set_hover_reset] = createState(0)

const targets = new Map<
	string,
	(paths: string[], anchor: string, x: number, y: number) => void
>()

const idle_session: drag_session = {
	drag: null,
	outcome: "pending",
	hover: null,
}
let session: drag_session = { ...idle_session }

type point = { x: number; y: number }

type lost_drag_watch = {
	saw_desktop_motion(): void
	cancel_if_lost(): void
	stop(): void
}

let drag_watch: lost_drag_watch | null = null

function clear_hover_everywhere() {
	set_hover_reset(hover_reset.peek() + 1)
}

function stop_drag_watch() {
	drag_watch?.stop()
	drag_watch = null
}

function is_point(value: unknown): value is point {
	if (typeof value !== "object" || value === null) return false

	const candidate = value as Record<string, unknown>
	return typeof candidate.x === "number" && typeof candidate.y === "number"
}

function cursor_position(reply: result<query_reply>): result<point> {
	if (!reply.ok) return reply
	if (!is_point(reply.value.data))
		return err(`Unexpected cursor reply: ${reply.value.raw}`)
	return ok(reply.value.data)
}

// BUG: Hyprland's XWayland drag bridge sends no leave, cancel or finish to the
// source when a drag moves over or drops onto an XWayland window, so GTK never
// ends the drag. Polling the cursor hides the ghost once it moves without any
// desktop drag motion, and plain pointer motion back on the desktop, which
// only arrives once the drag is over, cancels the lost drag.

function watch_lost_drag(source: Gtk.DragSource): lost_drag_watch {
	let poll: timer | null = null
	let last_cursor: point | null = null
	let desktop_motion_since_poll = false
	let lost = false
	let failure_logged = false
	let reading = false

	function stop() {
		poll?.cancel()
		poll = null
		last_cursor = null
	}

	async function check_cursor() {
		const active = poll
		if (!active || reading) return

		reading = true
		const cursor = cursor_position(await hyprland_query("cursorpos"))
		reading = false
		if (active !== poll) return
		if (!cursor.ok) {
			if (!failure_logged)
				log_error(cursor, "desktop.drag: Failed to read cursor")
			failure_logged = true
			return
		}

		const previous = last_cursor
		last_cursor = cursor.value
		const moved =
			previous !== null &&
			(cursor.value.x !== previous.x || cursor.value.y !== previous.y)

		if (moved && !desktop_motion_since_poll) {
			stop()
			lost = true
			clear_hover_everywhere()
		}

		desktop_motion_since_poll = false
	}
	return {
		saw_desktop_motion() {
			lost = false
			desktop_motion_since_poll = true
			if (poll === null)
				poll = interval(cursor_poll_ms, () => void check_cursor())
		},
		cancel_if_lost() {
			if (!lost) return

			lost = false
			source.drag_cancel()
		},
		stop,
	}
}

function size_or(intrinsic: number | undefined, allocated: number): number {
	const size = intrinsic ?? -1
	return Math.max(1, size > 0 ? size : allocated)
}

function preview_item(
	widget: Gtk.Widget,
	anchor_widget: Gtk.Widget,
): preview_item | null {
	const [translated, x, y] = widget.translate_coordinates(anchor_widget, 0, 0)
	if (!translated) return null

	const live = Gtk.WidgetPaintable.new(widget)
	const paintable = live.get_current_image() ?? live
	return {
		paintable,
		x,
		y,
		width: size_or(paintable.get_intrinsic_width?.(), widget.get_width()),
		height: size_or(paintable.get_intrinsic_height?.(), widget.get_height()),
	}
}

function compose_preview(
	items: preview_item[],
	origin_x: number,
	origin_y: number,
	width: number,
	height: number,
): Gdk.Paintable | null {
	const snapshot = new Gtk.Snapshot()
	snapshot.push_opacity(0.9)

	for (const item of items) {
		snapshot.save()
		snapshot.translate(
			new Graphene.Point({ x: item.x - origin_x, y: item.y - origin_y }),
		)
		item.paintable.snapshot(snapshot, item.width, item.height)
		snapshot.restore()
	}

	snapshot.pop()
	return snapshot.to_paintable(new Graphene.Size({ width, height }))
}

function create_preview(
	widgets: Map<string, Gtk.Widget>,
	paths: string[],
	anchor: string,
	cursor_x: number,
	cursor_y: number,
): drag_preview | null {
	const anchor_widget = widgets.get(anchor)
	if (!anchor_widget) return null

	const items: preview_item[] = []
	for (const path of paths) {
		const widget = widgets.get(path)
		if (!widget) continue

		const item = preview_item(widget, anchor_widget)
		if (item) items.push(item)
	}

	if (items.length === 0) return null

	const min_x = Math.min(0, ...items.map((item) => item.x))
	const min_y = Math.min(0, ...items.map((item) => item.y))
	const max_x = Math.max(0, ...items.map((item) => item.x + item.width))
	const max_y = Math.max(0, ...items.map((item) => item.y + item.height))
	const width = Math.max(1, max_x - min_x)
	const height = Math.max(1, max_y - min_y)

	const paintable = compose_preview(items, min_x, min_y, width, height)
	if (!paintable) return null
	return {
		paintable,
		hotspot_x: -min_x + cursor_x,
		hotspot_y: -min_y + cursor_y,
		width,
		height,
	}
}

function drop_action(
	controller: Gtk.EventController,
	drop: Gdk.Drop,
): Gdk.DragAction {
	const actions = drop.get_actions()
	const drag = drop.get_drag()
	if (drag && drag === session.drag && actions & DragAction.MOVE)
		return DragAction.MOVE
	if (
		held(controller.get_current_event_state(), ModifierType.CONTROL_MASK) &&
		actions & DragAction.COPY
	)
		return DragAction.COPY
	if (actions & DragAction.MOVE) return DragAction.MOVE
	if (actions & DragAction.COPY) return DragAction.COPY
	return 0
}

export type desktop_drag_controller = {
	dragged_paths: Accessor<Set<string>>
	preview: Accessor<drag_preview | null>
	position: Accessor<{ x: number; y: number }>
	hovered: Accessor<boolean>
	attach_source(widget: Gtk.Widget, path: string, on_begin: () => void): void
	attach_target(widget: Gtk.Fixed): void
	leave(): void
}

async function read_drop_paths(
	drop: Gdk.Drop,
	cancellable: Gio.Cancellable,
): Promise<result<string[]>> {
	const opened = await attempt_async(() =>
		drop.read_async([uri_list], GLib.PRIORITY_DEFAULT, cancellable),
	)
	if (!opened.ok) return opened

	const [stream] = opened.value
	if (!stream) return err("Drop provided no file URI list")

	const text = await read_file_text(stream, cancellable)
	if (!text.ok) return text
	return ok([...new Set(uri_list_paths(text.value))])
}

function move_selection_to_point(
	grid: Accessor<desktop_grid_data>,
	paths: string[],
	anchor: string,
	point: point,
) {
	const { id, metrics } = grid.peek()
	const slot = metrics
		? nearest_slot_index_for_point(point.x, point.y, metrics)
		: 0

	move_desktop_files({ to: id, paths, slot, anchor })
	desktop_interaction.select(paths)
}

function finish_drag(snapshot: drag_state | null, delete_data: boolean) {
	const hover = session.hover
	if (
		snapshot &&
		delete_data &&
		session.outcome === "pending" &&
		hover &&
		hover.monitor_id !== snapshot.source
	)
		targets.get(hover.monitor_id)?.(
			snapshot.paths,
			snapshot.anchor,
			hover.x,
			hover.y,
		)

	session = { ...idle_session }
	stop_drag_watch()
	set_active_drag(null)
	set_drag_preview(null)
	desktop_interaction.redraw()
}

function create_drag_source(
	grid: Accessor<desktop_grid_data>,
	widgets: Map<string, Gtk.Widget>,
): desktop_drag_controller["attach_source"] {
	function attach_source(
		widget: Gtk.Widget,
		path: string,
		on_begin: () => void,
	) {
		widgets.set(path, widget)
		const source = Gtk.DragSource.new()
		source.connect("prepare", (controller, x, y) => {
			stop_drag_watch()
			const copying = held(
				controller.get_current_event_state(),
				ModifierType.CONTROL_MASK,
			)
			controller.set_actions(
				copying ? DragAction.COPY : DragAction.MOVE | DragAction.COPY,
			)

			const selected = desktop_interaction.selected.peek()
			const paths = selected.includes(path) ? selected : [path]
			set_drag_preview(null)
			controller.set_icon(blank_texture(), 0, 0)

			const preview = create_preview(widgets, paths, path, x, y)

			on_begin()
			session = { ...idle_session }
			desktop_interaction.select(paths)
			drag_watch = watch_lost_drag(controller)
			set_active_drag({ paths, anchor: path, source: grid.peek().id })
			set_drag_preview(preview)
			return build_file_content_provider({
				paths,
				operation: copying ? "copy" : "cut",
			})
		})

		source.connect("drag-begin", (_source, drag) => {
			session.drag = drag
		})

		source.connect("drag-cancel", (_source, drag) => {
			if (session.drag !== drag) return false

			stop_drag_watch()
			session.outcome = "canceled"
			set_drag_preview(null)
			clear_hover_everywhere()
			return true
		})

		source.connect("drag-end", (_source, drag, delete_data) => {
			if (session.drag === drag) finish_drag(active_drag.peek(), delete_data)
		})

		widget.add_controller(source)
		onCleanup(() => {
			if (widgets.get(path) === widget) widgets.delete(path)
		})
	}

	return attach_source
}

async function complete_drop(
	grid: Accessor<desktop_grid_data>,
	drop: Gdk.Drop,
	action: Gdk.DragAction,
	point: point,
) {
	const drag = drop.get_drag()
	const cancellable = new Gio.Cancellable()
	const deadline = timeout(uri_read_timeout_ms, () => cancellable.cancel())

	async function place_drop(): Promise<result<boolean>> {
		const state = drag && drag === session.drag ? active_drag.peek() : null
		const read = await read_drop_paths(drop, cancellable)
		if (!read.ok) return read

		const paths = read.value
		if (!paths.length) {
			console.error("desktop.drop: Drop contains no local files")
			return ok(false)
		}
		if (
			state &&
			(session.drag !== drag ||
				session.outcome === "canceled" ||
				active_drag.peek() !== state)
		)
			return ok(false)

		const internal =
			state &&
			paths.every(
				(path) => state.paths.includes(path) && !!monitor_of_desktop_path(path),
			)

		if (internal && action === DragAction.MOVE) {
			session.outcome = "handled"
			move_selection_to_point(grid, state.paths, state.anchor, point)
			return ok(true)
		}

		const imported = await import_files_to_desktop({
			paths,
			to: grid.peek().id,
			operation: action === DragAction.COPY ? "copy" : "move",
			point,
		})
		return ok(
			imported.failures.length === 0 && imported.created_paths.length > 0,
		)
	}

	const completed = await guard_async(place_drop)
	deadline.cancel()

	const placed =
		log_error(completed, "desktop.drop: Failed to complete drop") &&
		completed.value
	if (!placed) {
		drop.finish(0)
		return
	}

	if (drag && drag === session.drag && session.outcome !== "canceled")
		set_drag_preview(null)
	drop.finish(action)
}

function create_desktop_drop_target(grid: Accessor<desktop_grid_data>) {
	const [position, set_position] = createState({ x: 0, y: 0 })
	const [hovered, set_hovered] = createState(false)

	const unsubscribe_drag = active_drag.subscribe(() => set_hovered(false))
	const unsubscribe_hover_reset = hover_reset.subscribe(() =>
		set_hovered(false),
	)

	onCleanup(() => {
		unsubscribe_drag()
		unsubscribe_hover_reset()
	})

	function note_hover(x: number, y: number): void {
		const state = active_drag.peek()
		const monitor_id = grid.peek().id
		if (state && state.source !== monitor_id)
			session.hover = { monitor_id, x, y }
	}

	function track(x: number, y: number) {
		set_position({ x, y })
		set_hovered(true)
		drag_watch?.saw_desktop_motion()
	}

	function leave() {
		if (session.hover?.monitor_id === grid.peek().id) session.hover = null
		set_hovered(false)
	}

	function attach_target(widget: Gtk.Fixed) {
		const target = Gtk.DropTargetAsync.new(
			Gdk.ContentFormats.new_for_gtype(Gdk.FileList.$gtype).union(
				Gdk.ContentFormats.new([uri_list]),
			),
			DragAction.MOVE | DragAction.COPY,
		)

		target.connect(
			"accept",
			(_controller, drop) =>
				grid.peek().metrics !== null &&
				(drop.get_formats().contain_gtype(Gdk.FileList.$gtype) ||
					drop.get_formats().contain_mime_type(uri_list)),
		)

		target.connect("drag-enter", (controller, drop, x, y) => {
			note_hover(x, y)
			return drop_action(controller, drop)
		})
		target.connect("drag-motion", (controller, drop, x, y) => {
			note_hover(x, y)
			track(x, y)
			return drop_action(controller, drop)
		})
		target.connect("drag-leave", leave)

		const motion = new Gtk.EventControllerMotion()
		motion.connect("motion", () => drag_watch?.cancel_if_lost())
		widget.add_controller(motion)

		target.connect("drop", (controller, drop, x, y) => {
			const action = drop_action(controller, drop)
			if (!action) return false

			void complete_drop(grid, drop, action, { x, y })
			return true
		})
		widget.add_controller(target)
	}

	return { position, hovered, attach_target, leave }
}

function track_target(grid: Accessor<desktop_grid_data>): void {
	function register_target() {
		const monitor_id = grid.peek().id
		targets.set(monitor_id, (paths, anchor, x, y) => {
			session.outcome = "handled"
			set_drag_preview(null)
			move_selection_to_point(grid, paths, anchor, { x, y })
		})
		return monitor_id
	}

	let registered = register_target()
	const unsubscribe = grid.subscribe(() => {
		const monitor_id = grid.peek().id
		if (monitor_id === registered) return

		targets.delete(registered)
		registered = register_target()
	})

	onCleanup(() => {
		unsubscribe()
		targets.delete(registered)
	})
}

export function create_desktop_drag_controller(
	grid: Accessor<desktop_grid_data>,
	widgets: Map<string, Gtk.Widget>,
): desktop_drag_controller {
	const target = create_desktop_drop_target(grid)
	track_target(grid)

	return {
		dragged_paths,
		preview: drag_preview,
		position: target.position,
		hovered: target.hovered,
		attach_source: create_drag_source(grid, widgets),
		attach_target: target.attach_target,
		leave: target.leave,
	}
}

export function DragLayer({ drag }: { drag: desktop_drag_controller }) {
	const picture = new Gtk.Picture({ canTarget: false, visible: false })
	return (
		<Gtk.Fixed
			canTarget={false}
			hexpand
			vexpand
			$={(fixed) => {
				fixed.put(picture, 0, 0)

				const place = () => {
					const ghost = drag.preview.peek()
					if (!options.desktop.enabled() || !ghost || !drag.hovered.peek()) {
						if (!ghost) picture.set_paintable(null)
						picture.visible = false
						return
					}

					const point = drag.position.peek()
					picture.paintable = ghost.paintable
					picture.widthRequest = ghost.width
					picture.heightRequest = ghost.height
					fixed.move(
						picture,
						Math.round(point.x - ghost.hotspot_x),
						Math.round(point.y - ghost.hotspot_y),
					)
					picture.visible = true
				}

				place()
				const unsubscribers = [
					drag.position.subscribe(place),
					drag.hovered.subscribe(place),
					drag.preview.subscribe(place),
				]
				onCleanup(() => {
					for (const unsubscribe of unsubscribers) unsubscribe()
				})
			}}
		/>
	)
}
