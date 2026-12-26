import app from "$lib/app"

import { Astal, Gtk } from "ags/gtk4"
import { createState, onCleanup } from "ags"

import AstalWp from "gi://AstalWp"

import { type timer, timeout } from "$lib/time"
import { brightness_icon } from "$lib/icons"
import { ignore_input } from "$lib/windowing"
import { clamp_unit } from "$lib/clamp_unit"

import { brightness } from "$service/brightness"

import options, { scaled } from "$shell/options"

import { PopupWindow } from "widget/shared/PopupWindow"

const audio = AstalWp.get_default()

export namespace OSD {
	const { VERTICAL } = Gtk.Orientation
	const { OVERLAY } = Astal.Layer
	const { IGNORE } = Astal.Exclusivity
	const { NONE } = Astal.Keymode

	export function Window() {
		if (window) return window

		const disconnect_listeners = connect_listeners()
		onCleanup(() => {
			hide_timer?.cancel()
			hide_timer = null
			disconnect_listeners()
			window = null
		})

		window = (
			<PopupWindow
				name="state-display"
				application={app}
				layout={options.osd.position}
				layer={OVERLAY}
				keymode={NONE}
				exclusivity={IGNORE}
				visible={reveal}
				handle_closing={false}
				onNotifyVisible={ignore_input}
				$={ignore_input}
			>
				<Gtk.AspectFrame obeyChild={false} ratio={1}>
					<box class="state-display" orientation={VERTICAL} hexpand vexpand>
						<image
							iconName={content.as((value) => value.icon)}
							pixelSize={scaled(64)}
							useFallback
							vexpand
							hexpand
						/>
						<Gtk.ProgressBar
							class={content.as((value) =>
								value.muted ? "percentage muted" : "percentage",
							)}
							fraction={content.as((value) => fraction(value.value))}
							hexpand
						/>
					</box>
				</Gtk.AspectFrame>
			</PopupWindow>
		) as Gtk.Window
		return window
	}

	type osd_content = {
		icon: string
		value: number
		muted: boolean
	}

	const [reveal, set_reveal] = createState(false)

	const [content, set_content] = createState<osd_content>({
		icon: "",
		value: 0,
		muted: false,
	})

	let hide_timer: timer | null = null

	let window: Gtk.Window | null = null

	function fraction(value: number) {
		if (!Number.isFinite(value)) return 0
		return clamp_unit(value)
	}

	function show(next_content: osd_content) {
		set_content(next_content)
		set_reveal(true)

		hide_timer?.cancel()
		hide_timer = timeout(options.osd.dismiss.peek(), () => {
			set_reveal(false)
		})
	}

	function watch_endpoint(endpoint: AstalWp.Endpoint) {
		const changed = () =>
			show({
				value: endpoint.get_volume(),
				icon: endpoint.get_volume_icon(),
				muted: endpoint.get_mute(),
			})
		const handlers = [
			endpoint.connect("notify::volume", changed),
			endpoint.connect("notify::mute", changed),
		]
		return () => {
			for (const handler of handlers) endpoint.disconnect(handler)
		}
	}

	function watch_brightness(kind: "screen" | "keyboard") {
		const property = kind === "screen" ? "display" : "kbd"
		const handler = brightness.connect(`notify::${property}`, () => {
			if (!brightness.initialized) return

			const level = brightness[property]
			show({ value: level, icon: brightness_icon(level, kind), muted: false })
		})
		return () => brightness.disconnect(handler)
	}

	function connect_listeners() {
		const disconnects = [
			watch_endpoint(audio.get_default_speaker()),
			watch_endpoint(audio.get_default_microphone()),
			watch_brightness("screen"),
			watch_brightness("keyboard"),
		]
		return () => {
			for (const disconnect of disconnects) disconnect()
		}
	}
}
