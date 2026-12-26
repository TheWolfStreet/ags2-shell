import app from "$lib/app"

import {
	type Accessor,
	createBinding,
	createComputed,
	createState,
	For,
	onCleanup,
} from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import Gio from "gi://Gio"
import AstalMpris from "gi://AstalMpris"
import AstalWp from "gi://AstalWp"

import env from "$lib/env"
import icons, { brightness_icon } from "$lib/icons"
import { attempt, log_error, log_error_async } from "$lib/result"
import { debounce } from "$lib/time"
import { create_texture_request } from "$lib/textures"
import { notification_daemon } from "$lib/notification_daemon"
import { clamp_unit } from "$lib/clamp_unit"
import { fallback_monitor_height } from "$lib/windowing"

import { brightness } from "$service/brightness"

import options, { scaled, scale_factor } from "$shell/options"

import { Settings } from "widget/Settings"
import { PanelButton } from "widget/Bar/components/PanelButton"
import { create_popup_position, PopupWindow } from "widget/shared/PopupWindow"

import { Network } from "./components/Network"
import { Audio } from "./components/Audio"
import { ToggleButton } from "./components/SubmenuControls"
import { Bluetooth } from "./components/Bluetooth"
import { DisplayMirroring } from "./components/DisplayMirroring"
import { KeyboardLayout } from "./components/KeyboardLayout"
import { MediaPlayer } from "./components/MediaPlayer"
import { PowerProfiles } from "./components/PowerProfiles"

const { CENTER } = Gtk.Align
const { VERTICAL } = Gtk.Orientation
const { VERTICAL: scroll_vertical } = Gtk.EventControllerScrollFlags
const { COVER } = Gtk.ContentFit
const { BUTTON_MIDDLE } = Gdk
const { scheme } = options.theme

const audio = AstalWp.get_default()
const media = AstalMpris.get_default()
const avatar_size = scaled(56)

export namespace QuickSettings {
	export function Button() {
		function on_scroll(_controller: unknown, _dx: number, dy: number) {
			nudge_volume(-dy * 0.025)
			return true
		}

		function on_press(self: Gtk.GestureClick) {
			if (self.get_current_button() === BUTTON_MIDDLE) toggle_speaker_mute()
			self.reset()
		}

		return (
			<PanelButton target_window="quicksettings">
				<Gtk.EventControllerScroll
					flags={scroll_vertical}
					onScroll={on_scroll}
				/>
				<Gtk.GestureClick button={0} onPressed={on_press} />
				<box class="horizontal">
					<KeyboardLayout />
					<PowerProfiles.State.Power />
					<PowerProfiles.State.Asus />
					<Audio.State.Speaker />
					<Audio.State.Microphone />
					<DoNotDisturbState />
					<Network.State />
					<Bluetooth.State />
				</box>
			</PanelButton>
		)
	}

	export function Window() {
		Network.Wifi.Window()
		Bluetooth.Window()

		const players = createBinding(media, "players")
		const popup_width = createComputed(() =>
			Math.round(options.quicksettings.width() * scale_factor()),
		)
		const max_content_height = create_max_content_height()
		return (
			<PopupWindow
				name="quicksettings"
				application={app}
				layout={layout}
				attach_to_bar
			>
				<Gtk.ScrolledWindow
					hscrollbarPolicy={Gtk.PolicyType.NEVER}
					vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
					propagateNaturalHeight
					propagateNaturalWidth
					maxContentHeight={max_content_height}
				>
					<box
						class="quicksettings vertical"
						css={popup_width.as((width) => `min-width: ${width}px;`)}
						orientation={VERTICAL}
					>
						<Header />
						<box class="sliders-box vertical" orientation={VERTICAL}>
							<ToggleRow
								toggles={[<Audio.Sliders.Volume />]}
								menus={[<Audio.SinkSelector />, <Audio.AppMixer />]}
							/>
							<Audio.Sliders.Microphone />
							<BrightnessSlider />
						</box>
						<ToggleRow
							toggles={[<Network.Wifi.Toggle />, <Bluetooth.Toggle />]}
							menus={[<Network.Wifi.Selector />, <Bluetooth.Selector />]}
						/>
						<ToggleRow toggles={[<DarkModeToggle />, <DoNotDisturbToggle />]} />
						<ToggleRow
							toggles={[<PowerProfiles.Toggle />, <DisplayMirroring.Toggle />]}
							menus={[
								<PowerProfiles.Selector />,
								<DisplayMirroring.Selector />,
							]}
						/>
						<box
							class="media vertical"
							visible={players.as((list) => list.length > 0)}
							orientation={VERTICAL}
						>
							<For each={players}>
								{(player: AstalMpris.Player) => <MediaPlayer player={player} />}
							</For>
						</box>
					</box>
				</Gtk.ScrolledWindow>
			</PopupWindow>
		)
	}
}

function nudge_volume(delta: number) {
	const speaker = audio?.get_default_speaker()
	if (!speaker) return

	const current = speaker.get_volume() ?? 0
	speaker.set_volume(clamp_unit(current + delta))
}

function toggle_speaker_mute() {
	const speaker = audio?.get_default_speaker()
	if (speaker) speaker.set_mute(!speaker.get_mute())
}

function ToggleRow({
	toggles,
	menus = [],
}: {
	toggles: JSX.Element[]
	menus?: JSX.Element[]
}) {
	return (
		<box orientation={VERTICAL}>
			<box class="row horizontal" homogeneous>
				{toggles}
			</box>
			{menus}
		</box>
	)
}

function Avatar() {
	const [revision, set_revision] = createState(0)
	const refresh = debounce(0, () => set_revision((n) => n + 1))

	const selected = createComputed(() => {
		revision()
		return create_texture_request(env.paths.avatar, avatar_size()).result
	})

	let current: Gdk.Texture | null = null
	const paintable = createComputed(() => {
		const texture = selected()()
		if (texture !== undefined) current = texture
		return current as Gdk.Paintable
	})

	onCleanup(refresh.cancel)
	const monitored = attempt(() =>
		Gio.File.new_for_path(env.paths.avatar).monitor_file(
			Gio.FileMonitorFlags.WATCH_MOVES,
			null,
		),
	)
	if (log_error(monitored, "quicksettings.avatar: Failed to watch avatar")) {
		const monitor = monitored.value
		const changed = monitor.connect("changed", () => refresh.call())
		onCleanup(() => {
			monitor.disconnect(changed)
			monitor.cancel()
		})
	}
	return (
		<Gtk.Picture
			class="avatar"
			paintable={paintable}
			widthRequest={avatar_size}
			heightRequest={avatar_size}
			halign={CENTER}
			valign={CENTER}
			contentFit={COVER}
			canShrink
		/>
	)
}

function Header() {
	return (
		<box class="header horizontal">
			<Avatar />
			<box orientation={VERTICAL} valign={CENTER}>
				<box>
					<label class="username" label={env.username} />
				</box>
			</box>
			<box hexpand />
			<Settings.Button />
		</box>
	)
}

function create_max_content_height(): Accessor<number> {
	const [monitors, set_monitors] = createState(app.get_monitors())
	let geometry_handlers: [Gdk.Monitor, number][] = []

	function disconnect_geometry() {
		for (const [monitor, handler] of geometry_handlers)
			monitor.disconnect(handler)
	}

	function refresh_monitors() {
		disconnect_geometry()
		const current = app.get_monitors()
		geometry_handlers = current.map((monitor) => [
			monitor,
			monitor.connect("notify::geometry", () => set_monitors([...current])),
		])
		set_monitors(current)
	}

	const monitors_handler = app.connect("notify::monitors", refresh_monitors)
	refresh_monitors()
	onCleanup(() => {
		app.disconnect(monitors_handler)
		disconnect_geometry()
	})

	return createComputed(() => {
		const heights = monitors().map((monitor) => monitor.get_geometry().height)
		const minimum = heights.length
			? Math.min(...heights)
			: fallback_monitor_height
		return Math.max(200, minimum - Math.round(96 * scale_factor()))
	})
}

const layout = create_popup_position(options.quicksettings.position)

function set_display_brightness(value: number, tag: string) {
	log_error_async(brightness.set_display(value), tag)
}

function BrightnessSlider() {
	let restore_level = 1

	function toggle_brightness_mute() {
		if (brightness.display > 0) {
			restore_level = brightness.display
			set_display_brightness(0, "brightness.toggle:")
			return
		}

		set_display_brightness(restore_level, "brightness.toggle:")
	}

	const display = createBinding(brightness, "display")
	return (
		<box
			class="control-unit"
			visible={createBinding(brightness, "display_available")}
		>
			<button
				valign={CENTER}
				onClicked={toggle_brightness_mute}
				tooltipText={display.as(
					(v) => `Screen Brightness: ${Math.floor(v * 100)}% `,
				)}
			>
				<image
					iconName={display.as((value) => brightness_icon(value))}
					useFallback
				/>
			</button>
			<slider
				drawValue={false}
				hexpand
				value={display}
				onChangeValue={(_slider, _scroll, proposed) =>
					set_display_brightness(proposed, "brightness.slider:")
				}
			/>
		</box>
	)
}

function DarkModeToggle() {
	const is_dark = scheme.as((value) => value === "dark")

	function toggle_theme_scheme() {
		scheme.set(is_dark.peek() ? "light" : "dark")
	}
	return (
		<ToggleButton
			icon_name={is_dark.as((dark) => icons.color[dark ? "dark" : "light"])}
			label={is_dark.as((dark) => (dark ? "Dark" : "Light"))}
			on_toggle={toggle_theme_scheme}
			active={is_dark}
		/>
	)
}

const do_not_disturb = createBinding(notification_daemon, "dontDisturb")

function DoNotDisturbToggle() {
	return (
		<ToggleButton
			icon_name={do_not_disturb.as((value) =>
				value ? icons.notifications.silent : icons.notifications.noisy,
			)}
			label={do_not_disturb.as((value) => (value ? "Silent" : "Normal"))}
			on_toggle={() =>
				notification_daemon.set_dont_disturb(
					!notification_daemon.get_dont_disturb(),
				)
			}
			active={do_not_disturb}
		/>
	)
}

function DoNotDisturbState() {
	return (
		<image
			iconName={icons.notifications.silent}
			visible={do_not_disturb}
			useFallback
		/>
	)
}
