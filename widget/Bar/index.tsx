import { With, createBinding, createComputed, onCleanup } from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"

import cairo from "cairo"
import LayerShell from "gi://Gtk4LayerShell"

import { debounce, format_clock } from "$lib/time"
import icons from "$lib/icons"
import { log_error } from "$lib/result"
import {
	schedule_monitor_window_release,
	create_monitor_fullscreen,
} from "$lib/windowing"

import { screen_capture } from "$service/screen_capture"

import options, { bar_on_top } from "$shell/options"

import { screen_corner_radius } from "style/runtime_css"

import { PowerMenu } from "widget/PowerMenu"
import { set_bar_thickness } from "widget/shared/PopupWindow"

import { DateMenu } from "./components/DateMenu"
import { Battery } from "./components/Buttons/Battery"
import { ColorPicker } from "./components/Buttons/ColorPicker"
import { MediaIndicator } from "./components/Buttons/MediaIndicator"
import { SystemTray } from "./components/Buttons/SystemTray"
import { WindowList } from "./components/Buttons/WindowList"
import { PanelButton } from "./components/PanelButton"
import { Launcher } from "./components/Launcher"
import { Overview } from "./components/Overview"
import { Notifications } from "./components/Notifications"
import { QuickSettings } from "./components/QuickSettings"

const { START, CENTER, END } = Gtk.Align
const { VERTICAL } = Gtk.Orientation
const { WindowAnchor, Layer } = Astal
const { TOP, BOTTOM, LEFT, RIGHT } = WindowAnchor
const { TOP: top_layer } = Layer

const { transparent, position, corners } = options.bar
const { padding } = options.theme

const corner_style = createComputed(() => {
	const radius = screen_corner_radius(
		options.theme.roundness(),
		options.hyprland.gaps(),
		corners(),
	)
	return radius >= padding() ? "corners" : "flat"
})

function ScreenCorner({ edge }: { edge: "top-center" | "bottom-center" }) {
	const visible = createComputed(() => !transparent() && position() === edge)
	return (
		<box
			class={corner_style.as((value) => `screen-corner ${value} ${edge}`)}
			visible={visible}
			overflow={Gtk.Overflow.HIDDEN}
		>
			<box class="shadow" hexpand>
				<box class="border" hexpand>
					<box class="corner" hexpand />
				</box>
			</box>
		</box>
	)
}

function RecordingIndicator() {
	return (
		<PanelButton
			class="recorder"
			visible={createBinding(screen_capture, "recording")}
			onClicked={() => {
				log_error(
					screen_capture.stop_recording(),
					"bar.recording: Failed to stop recording",
				)
			}}
		>
			<box class="horizontal">
				<image iconName={icons.recorder.recording} />
				<label
					label={createBinding(screen_capture, "timer").as(
						(value) => format_clock(value) + " ",
					)}
				/>
			</box>
		</PanelButton>
	)
}

export function Bar({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
	const in_bar = options.taskbar.location.as((value) => value === "bar")
	const visible = create_monitor_fullscreen(gdkmonitor).as((value) => !value)
	const is_top = position.as(bar_on_top)
	const { track_window, track_panel } = create_panel_area()

	void (
		<window
			name="bar"
			visible={visible}
			class={transparent.as((value) => (value ? "bar transparent" : "bar"))}
			gdkmonitor={gdkmonitor}
			layer={top_layer}
			anchor={is_top.as((top) => (top ? TOP : BOTTOM) | LEFT | RIGHT)}
			$={track_window}
		>
			<box
				orientation={VERTICAL}
				valign={is_top.as((top) => (top ? START : END))}
			>
				<ScreenCorner edge="bottom-center" />
				<box class="panel" $={track_panel}>
					<centerbox hexpand valign={CENTER}>
						<box $type="start" class="horizontal" valign={CENTER}>
							<Launcher.Button />
							<Overview.Button />
							<box visible={in_bar}>
								<With value={in_bar}>{(show) => show && <WindowList />}</With>
							</box>
						</box>

						<box $type="center" class="horizontal" valign={CENTER}>
							<DateMenu.Button />
						</box>

						<box $type="end" class="horizontal" valign={CENTER}>
							<MediaIndicator />
							<Notifications.Button />
							<ColorPicker />
							<SystemTray />
							<RecordingIndicator />
							<QuickSettings.Button />
							<Battery />
							<PowerMenu.Button />
						</box>
					</centerbox>
				</box>
				<ScreenCorner edge="top-center" />
			</box>
		</window>
	)
}

function create_panel_area(): {
	track_window: (window: Astal.Window) => void
	track_panel: (panel: Gtk.Widget) => void
} {
	let bar_window: Astal.Window | null = null
	let panel: Gtk.Widget | null = null
	let layout_surface: Gdk.Surface | null = null
	let layout_handler = 0
	let realize_handler = 0

	function sync_panel_area() {
		const surface = bar_window?.get_surface()
		if (!bar_window || !panel || !surface) return

		const [, height] = panel.measure(VERTICAL, -1)
		LayerShell.set_exclusive_zone(bar_window, height)
		set_bar_thickness(height)

		const region = new cairo.Region()
		region.unionRectangle({
			x: 0,
			y: bar_on_top(position.peek()) ? 0 : surface.get_height() - height,
			width: surface.get_width(),
			height,
		})
		surface.set_input_region(region)
	}

	const reposition = debounce(0, () => {
		if (!bar_window) return

		LayerShell.set_exclusive_zone(bar_window, 0)
		sync_panel_area()
	})
	const unsubscribe_reposition = position.subscribe(() => reposition.call())

	function release_surface() {
		if (layout_surface && layout_handler)
			layout_surface.disconnect(layout_handler)
	}

	function hook_surface() {
		const surface = bar_window?.get_surface()
		if (!surface || surface === layout_surface) return

		release_surface()
		layout_surface = surface
		layout_handler = surface.connect("layout", sync_panel_area)
		sync_panel_area()
	}

	function track_window(self: Astal.Window) {
		bar_window = self
		if (self.get_realized()) hook_surface()
		realize_handler = self.connect("realize", hook_surface)
	}

	function track_panel(self: Gtk.Widget) {
		panel = self
	}

	onCleanup(() => {
		reposition.cancel()
		release_surface()
		if (bar_window && realize_handler) bar_window.disconnect(realize_handler)
		schedule_monitor_window_release(bar_window)
		unsubscribe_reposition()
	})
	return { track_window, track_panel }
}
