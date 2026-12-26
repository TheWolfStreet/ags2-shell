import { Gtk } from "ags/gtk4"
import { type Accessor, createComputed, createBinding, For, With } from "ags"

import AstalWp from "gi://AstalWp"
import GLib from "gi://GLib"
import Pango from "gi://Pango"

import icons, { substitute_icon_name } from "$lib/icons"
import { notify_missing_programs } from "$lib/notification_daemon"
import { launch_program } from "$lib/app_launch"
import { log_error } from "$lib/result"
import { clamp_unit } from "$lib/clamp_unit"
import type { maybe_accessor } from "$lib/gtk"

import { Arrow, Menu, SettingsRow } from "./SubmenuControls"

const { CENTER, END } = Gtk.Align
const { VERTICAL } = Gtk.Orientation
const { EllipsizeMode } = Pango

const audio = AstalWp.get_default()
const app_mixer_name = "app-mixer"
const device_selector_name = "device-selector"

const playback = audio.get_audio()
const speaker_list = createBinding(playback, "speakers")
const stream_list = createBinding(playback, "streams")
const speakers = speaker_list.as((value) => value ?? [])
const streams = stream_list.as((value) => value ?? [])

export namespace Audio {
	export function AppMixer() {
		return (
			<AudioMenu
				name={app_mixer_name}
				icon_name={icons.audio.mixer}
				title="App Mixer"
			>
				<For each={streams}>
					{(stream: AstalWp.Node) => <MixerEntry node={stream} />}
				</For>
			</AudioMenu>
		)
	}

	export function SinkSelector() {
		return (
			<AudioMenu
				name={device_selector_name}
				icon_name={icons.audio.devices}
				title="Device Selector"
			>
				<For each={speakers}>
					{(endpoint: AstalWp.Endpoint) => <SinkEntry endpoint={endpoint} />}
				</For>
			</AudioMenu>
		)
	}

	export namespace State {
		export function Speaker() {
			return <Endpoint endpoint={createBinding(audio, "defaultSpeaker")} />
		}

		export function Microphone() {
			return <Endpoint endpoint={createBinding(audio, "defaultMicrophone")} />
		}

		function Endpoint({
			endpoint,
		}: {
			endpoint: Accessor<AstalWp.Endpoint | null>
		}) {
			return (
				<With value={endpoint}>
					{(endpoint: AstalWp.Endpoint | null) => {
						if (!endpoint) return <box visible={false} />
						return (
							<image
								iconName={createBinding(endpoint, "volumeIcon")}
								useFallback
							/>
						)
					}}
				</With>
			)
		}
	}

	export namespace Sliders {
		export function Volume() {
			const speaker = createBinding(audio, "defaultSpeaker")
			const has_sink = speakers.as((sinks) => sinks.length > 0)
			const has_stream = streams.as((streams) => streams.length > 0)
			return (
				<box>
					<ControlUnit device={speaker} />
					<box class="volume" valign={CENTER} visible={has_sink}>
						<Arrow name={device_selector_name} tooltip_text="Device Selector" />
						<Arrow
							name={app_mixer_name}
							visible={has_stream}
							tooltip_text="App Mixer"
						/>
					</box>
				</box>
			)
		}

		export function Microphone() {
			const mic = createBinding(audio, "defaultMicrophone")
			const inputs = createBinding(playback, "microphones")
			const available = createComputed(() => {
				const current = mic()
				if (!current) return false

				const id = createBinding(current, "id")()
				return inputs()?.some((input) => input.id === id) ?? false
			})
			return <ControlUnit device={mic} visible={available} />
		}

		function ControlUnit({
			device,
			visible = true,
		}: {
			device: Accessor<AstalWp.Node | null>
			visible?: maybe_accessor<boolean>
		}) {
			return (
				<With value={device}>
					{(node: AstalWp.Node | null) => {
						if (!node) return <box visible={false} />

						const volume = createBinding(node, "volume")
						const volume_tooltip = volume.as(
							(level) => `Volume: ${Math.floor((level ?? 0) * 100)}%`,
						)
						return (
							<box class="control-unit" visible={visible}>
								<button
									valign={CENTER}
									onClicked={() => node.set_mute(!node.get_mute())}
									tooltipText={volume_tooltip}
								>
									<image
										iconName={createBinding(node, "volumeIcon")}
										useFallback
									/>
								</button>
								<slider
									hexpand
									drawValue={false}
									value={volume}
									class={createBinding(node, "mute").as((muted) =>
										muted ? "muted" : "",
									)}
									onChangeValue={(_slider, _scroll, proposed) => {
										const value = clamp_unit(proposed)
										node.set_volume(value)
										node.set_mute(false)
									}}
								/>
							</box>
						)
					}}
				</With>
			)
		}
	}

	function MixerEntry({ node }: { node: AstalWp.Node }) {
		const name = createBinding(node, "name")
		return (
			<box hexpand class="mixer-item horizontal">
				<image
					iconName={name.as((value) => substitute_icon_name(value ?? ""))}
					tooltipText={createBinding(node, "description").as(
						(description) => description || "",
					)}
					useFallback
				/>
				<box orientation={VERTICAL}>
					<label
						xalign={0}
						maxWidthChars={28}
						ellipsize={EllipsizeMode.END}
						label={name.as((value) => value || "")}
					/>
					<slider
						hexpand
						drawValue={false}
						value={createBinding(node, "volume")}
						onChangeValue={(_slider, _scroll, proposed) => {
							const value = clamp_unit(proposed)
							node.set_volume(value)
						}}
					/>
				</box>
			</box>
		)
	}

	function SinkEntry({ endpoint }: { endpoint: AstalWp.Endpoint }) {
		const is_default_speaker = createBinding(endpoint, "isDefault")
		return (
			<button hexpand onClicked={() => endpoint.set_is_default(true)}>
				<box class="sink-item horizontal">
					<image
						iconName={createBinding(endpoint, "icon").as((icon) =>
							substitute_icon_name(icon),
						)}
						tooltipText={createBinding(endpoint, "name").as(
							(name) => name ?? "",
						)}
						useFallback
					/>
					<label
						label={(endpoint.description || "")
							.split(" ")
							.slice(0, 4)
							.join(" ")}
					/>
					<image
						iconName={icons.ui.tick}
						hexpand
						halign={END}
						visible={is_default_speaker}
						useFallback
					/>
				</box>
			</button>
		)
	}
}

async function open_audio_settings() {
	const path = GLib.find_program_in_path("pavucontrol")
	if (!path) {
		notify_missing_programs("pavucontrol")
		return
	}

	log_error(
		await launch_program([path]),
		"audio.settings: Failed to open pavucontrol",
	)
}

function AudioMenu({
	name,
	title,
	icon_name,
	children,
}: {
	name: string
	title: string
	icon_name: string
	children: JSX.Element
}) {
	return (
		<Menu name={name} icon_name={icon_name} title={title}>
			<box orientation={VERTICAL}>
				<box orientation={VERTICAL}>{children}</box>
				<Gtk.Separator />
				<SettingsRow on_clicked={() => void open_audio_settings()} />
			</box>
		</Menu>
	)
}
