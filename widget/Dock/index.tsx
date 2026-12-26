import {
	type Accessor,
	createBinding,
	createComputed,
	createMemo,
	createState,
	For,
	onCleanup,
} from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"

import cairo from "cairo"

import { debounce } from "$lib/time"
import { input_surface_css } from "$lib/gtk"
import {
	schedule_monitor_window_release,
	create_monitor_fullscreen,
} from "$lib/windowing"

import options, { scale_factor } from "$shell/options"

import { PopupWindow } from "widget/shared/PopupWindow"

import {
	create_dock_items,
	render_dock_item,
	side_config,
	type dock_side,
} from "./components/dock_items"

const { CENTER } = Gtk.Align
const { TOP } = Astal.Layer
const { EXCLUSIVE, IGNORE } = Astal.Exclusivity

const hide_delay_ms = 250
const icon_px = 64
const item_gap_px = 11
const usable_share = 0.88
const window_thickness_px = 94
const hotzone_px = 22
const edge_margin_px = 16

export namespace Dock {
	export function Window({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
		const dock = create_dock_layout(gdkmonitor)
		const hover = create_hover_zones()

		void (
			<>
				<Hotzone side="left" dock={dock} hover={hover} />
				<Hotzone side="bottom" dock={dock} hover={hover} />
				<DockSurface side="left" dock={dock} hover={hover} />
				<DockSurface side="bottom" dock={dock} hover={hover} />
			</>
		)
	}

	type surface_props = {
		side: dock_side
		dock: ReturnType<typeof create_dock_layout>
		hover: ReturnType<typeof create_hover_zones>
	}

	function Hotzone({ side, dock, hover }: surface_props) {
		const { gdkmonitor, side_active, visible, is_autohide, hotzone_thickness } =
			dock
		const { register_zone, release_hidden_zone } = hover
		const active = side_active(side)
		return (
			<window
				name={`dock-hotzone-${side}`}
				layer={TOP}
				exclusivity={IGNORE}
				keymode={Astal.Keymode.NONE}
				focusable={false}
				anchor={side_config[side].anchor}
				visible={createComputed(() => visible() && active() && is_autohide())}
				{...thickness_request(side, hotzone_thickness)}
				gdkmonitor={gdkmonitor}
				css={input_surface_css}
				onNotifyVisible={release_hidden_zone}
				$={register_zone}
			>
				<box class="dock-hotzone" hexpand vexpand css={input_surface_css} />
			</window>
		)
	}

	function DockSurface({ side, dock, hover }: surface_props) {
		const {
			gdkmonitor,
			side_active,
			dock_items,
			is_dock_location,
			dock_side,
			visible,
			is_static,
			window_thickness,
			dock_scale,
			edge_margin,
			icon_size,
		} = dock
		const { hovered, register_zone, release_hidden_zone } = hover
		const config = side_config[side]
		const active = side_active(side)
		const [surface_visible, set_surface_visible] = createState(false)
		const empty: ReturnType<typeof dock_items> = []
		let retained = empty
		const items = createMemo(() => {
			if (is_dock_location() && dock_side() === side) retained = dock_items()
			else if (!surface_visible()) retained = empty
			return retained
		})

		let content: Gtk.Widget | null = null
		return (
			<PopupWindow
				name={`dock-${side}`}
				layout={config.layout}
				layer={TOP}
				keymode={Astal.Keymode.NONE}
				focusable={false}
				exclusivity={createComputed(() =>
					active() && is_static() ? EXCLUSIVE : IGNORE,
				)}
				anchor={config.anchor}
				visible={createComputed(
					() => visible() && active() && (is_static() || hovered()),
				)}
				{...thickness_request(side, window_thickness)}
				gdkmonitor={gdkmonitor}
				handle_closing={false}
				onNotifyVisible={(self) => {
					set_surface_visible(self.get_visible())
					release_hidden_zone(self)
				}}
				$={(self) => {
					register_zone(self)
					set_surface_visible(self.get_visible())
					clip_input_to(self, () => content)
				}}
			>
				<box
					class={`dock-container ${config.class}`}
					css={dock_scale.as((value) => `--dock-scale: ${value};`)}
					orientation={config.orientation}
					halign={CENTER}
					marginStart={side === "left" ? edge_margin : 0}
					marginBottom={side === "left" ? 0 : edge_margin}
					$={(self) => {
						content = self
					}}
				>
					<For each={items}>
						{(item) => render_dock_item(item, side, icon_size)}
					</For>
				</box>
			</PopupWindow>
		)
	}

	function create_dock_layout(gdkmonitor: Gdk.Monitor) {
		const { mode, position, scale } = options.dock
		const dock_side = position.as((value): dock_side =>
			value === "center-left" ? "left" : "bottom",
		)
		const is_autohide = mode.as((value) => value === "autohide")
		const is_static = mode.as((value) => value === "static")
		const is_dock_location = options.taskbar.location.as(
			(value) => value === "dock",
		)

		const visible = create_monitor_fullscreen(gdkmonitor).as(
			(fullscreen) => !fullscreen,
		)
		const geometry = createBinding(gdkmonitor, "geometry")
		const dock_items = create_dock_items()

		const dock_scale = createMemo(() => {
			const requested_scale = scale_factor(scale)
			const item_count = dock_items().length
			if (item_count === 0) return requested_scale

			const monitor_geometry = geometry()
			const monitor_length =
				dock_side() === "left"
					? monitor_geometry.height
					: monitor_geometry.width
			const global_scale_factor = scale_factor()
			const usable_length = monitor_length * usable_share - 2
			const total_spacing = item_count * item_gap_px * global_scale_factor
			const total_icon_size = item_count * icon_px * global_scale_factor
			const scale_that_fits = (usable_length - total_spacing) / total_icon_size
			return Math.max(0.3, Math.min(requested_scale, scale_that_fits))
		})

		const pixel_scale = createComputed(() => dock_scale() * scale_factor())
		const hotzone_thickness = pixel_scale.as((value) =>
			Math.max(16, Math.round(hotzone_px * value)),
		)
		const window_thickness = createComputed(() =>
			dock_window_thickness(dock_scale()),
		)

		const edge_margin = pixel_scale.as((value) =>
			Math.round(edge_margin_px * value),
		)
		const icon_size = createMemo(() =>
			Math.max(16, Math.round(icon_px * pixel_scale())),
		)

		function side_active(side: dock_side) {
			return createComputed(
				() =>
					is_dock_location() && dock_items().length > 0 && dock_side() === side,
			)
		}

		return {
			gdkmonitor,
			dock_items,
			dock_side,
			is_dock_location,
			is_autohide,
			is_static,
			visible,
			side_active,
			dock_scale,
			edge_margin,
			icon_size,
			window_thickness,
			hotzone_thickness,
		}
	}

	function create_hover_zones() {
		const windows: Gtk.Window[] = []
		const [hovered, set_hovered] = createState(false)
		const hover_zones = new Set<Gtk.Window>()
		const hide = debounce(hide_delay_ms, () => set_hovered(false))

		function enter_hover_zone(window: Gtk.Window) {
			hover_zones.add(window)
			hide.cancel()
			if (!hovered()) set_hovered(true)
		}

		function leave_hover_zone(window: Gtk.Window) {
			hover_zones.delete(window)
			if (hover_zones.size === 0) hide.call()
		}

		function register_zone(window: Gtk.Window) {
			windows.push(window)
			const motion = new Gtk.EventControllerMotion()
			motion.connect("enter", () => enter_hover_zone(window))
			motion.connect("leave", () => leave_hover_zone(window))
			window.add_controller(motion)
		}

		function release_hidden_zone(window: Gtk.Window) {
			if (!window.get_visible()) leave_hover_zone(window)
		}

		onCleanup(() => {
			hover_zones.clear()
			hide.cancel()
			for (const window of windows) schedule_monitor_window_release(window)
		})
		return { hovered, register_zone, release_hidden_zone }
	}
}

function visible_box(window: Gtk.Window, content: Gtk.Widget) {
	const [valid, bounds] = content.compute_bounds(window)
	if (!valid) return null
	return {
		x: Math.floor(bounds.origin.x),
		y: Math.floor(bounds.origin.y),
		width: Math.ceil(bounds.size.width),
		height: Math.ceil(bounds.size.height),
	}
}

function same_box(a: cairo.RectangleInt | null, b: cairo.RectangleInt | null) {
	return (
		!!a &&
		!!b &&
		a.x === b.x &&
		a.y === b.y &&
		a.width === b.width &&
		a.height === b.height
	)
}

function clip_input_to(window: Gtk.Window, content: () => Gtk.Widget | null) {
	let input_box: cairo.RectangleInt | null = null
	let frame_clock: { clock: Gdk.FrameClock; handler: number } | null = null

	const sync_input = () => {
		const surface = window.get_surface()
		const widget = content()
		if (!widget || !surface) return

		const box = visible_box(window, widget)
		if (!box || same_box(box, input_box)) return

		const region = new cairo.Region()
		region.unionRectangle(box)
		surface.set_input_region(region)
		input_box = box
	}

	const follow_frames = () => {
		input_box = null
		const clock = window.get_frame_clock() ?? null
		if (clock === frame_clock?.clock || (!clock && !frame_clock)) return

		if (frame_clock) frame_clock.clock.disconnect(frame_clock.handler)
		frame_clock = clock
			? { clock, handler: clock.connect("after-paint", sync_input) }
			: null
	}

	const mapped = () => {
		follow_frames()
		sync_input()
	}
	window.connect("map", mapped)
	if (window.get_mapped()) mapped()
	onCleanup(() => {
		if (frame_clock) frame_clock.clock.disconnect(frame_clock.handler)
		frame_clock = null
	})
}

function thickness_request(side: dock_side, thickness: Accessor<number>) {
	return side === "left"
		? { widthRequest: thickness, heightRequest: -1, defaultWidth: 1 }
		: { widthRequest: -1, heightRequest: thickness, defaultHeight: 1 }
}

export function dock_window_thickness(dock_scale: number): number {
	return Math.max(
		48,
		Math.round(window_thickness_px * dock_scale * scale_factor()),
	)
}
