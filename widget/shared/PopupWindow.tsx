import app from "$lib/app"

import {
	createComputed,
	createState,
	onCleanup,
	onMount,
	type Accessor,
} from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"
import GObject from "ags/gobject"

import Graphene from "gi://Graphene"

import {
	is_accessor,
	peek_value,
	read_value,
	type maybe_accessor,
	type props,
} from "$lib/gtk"

import options, { bar_on_top } from "$shell/options"

type vertical_position = "top" | "center" | "bottom"

type horizontal_position = "left" | "center" | "right"

export type position = `${vertical_position}-${horizontal_position}` | "center"

const { START, CENTER, END } = Gtk.Align
const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor
const { ON_DEMAND } = Astal.Keymode
const { IGNORE } = Astal.Exclusivity
const { TOP: layer_top, OVERLAY: layer_overlay } = Astal.Layer
const { KEY_Escape } = Gdk
const { SLIDE_UP, SLIDE_DOWN, SLIDE_LEFT, SLIDE_RIGHT, CROSSFADE } =
	Gtk.RevealerTransitionType

type align_config = {
	halign: Gtk.Align
	valign: Gtk.Align
	transition_type: Gtk.RevealerTransitionType
}

type popup_props = Astal.Window.ConstructorProps & {
	children: JSX.Element | Array<JSX.Element>
	layout?: maybe_accessor<position>
	transition_type?: Gtk.RevealerTransitionType
}

export function create_popup_position(
	popup: Accessor<string>,
): Accessor<position> {
	return createComputed(() => {
		const vertical = options.bar.position().split("-")[0]
		const horizontal = popup().split("-").pop() ?? "center"
		return `${vertical}-${horizontal}` as position
	})
}

const [bar_thickness, set_bar_thickness] = createState(0)

export { bar_thickness, set_bar_thickness }

function bar_attachment() {
	const on_top = options.bar.position.as(bar_on_top)
	return {
		exclusivity: IGNORE,
		layer: layer_overlay,
		marginTop: createComputed(() => (on_top() ? bar_thickness() : 0)),
		marginBottom: createComputed(() => (on_top() ? 0 : bar_thickness())),
	}
}

export function PopupWindow({
	name,
	layout = "center",
	transition_type,
	visible = false,
	keymode = ON_DEMAND,
	anchor = TOP | BOTTOM | LEFT | RIGHT,
	exclusivity = IGNORE,
	layer = layer_top,
	handle_closing = true,
	attach_to_bar = false,
	on_key,
	children,
	$,
	...props
}: Omit<props<PopupWindowImpl, popup_props>, "name" | "class" | "decorated"> & {
	name: string
	handle_closing?: boolean
	attach_to_bar?: boolean
	on_key?: (keyval: number, modifiers: number) => void
}) {
	let window: PopupWindowImpl
	let unsubscribe_visibility: (() => void) | undefined

	const alignment = createComputed(() => position_alignment(read_value(layout)))
	const initial_visible = peek_value(visible)

	onCleanup(() => {
		unsubscribe_visibility?.()
		window?.perform_hide()
	})

	return (
		<RegisteredPopupWindow
			name={name}
			class={`popup-window ${name}`}
			decorated={false}
			visible={initial_visible}
			keymode={keymode}
			anchor={anchor}
			exclusivity={exclusivity}
			layer={layer}
			$={(popup_window) => {
				window = popup_window
				$?.(popup_window)
				if (is_accessor<boolean>(visible))
					unsubscribe_visibility = visible.subscribe(() =>
						popup_window.set_requested_visible(visible.peek()),
					)
			}}
			{...(attach_to_bar ? bar_attachment() : {})}
			{...props}
		>
			<Gtk.EventControllerKey
				onKeyPressed={(_controller, keyval, _keycode, modifiers) => {
					if (handle_closing && keyval === KEY_Escape) window.hide()
					on_key?.(keyval, modifiers)
				}}
			/>
			<Gtk.GestureClick
				onPressed={(_controller, _press_count, x, y) => {
					if (handle_closing) close_on_outside_click(window, x, y)
				}}
			/>

			<PopupRevealer
				get_window={() => window}
				alignment={alignment}
				transition_type={transition_type}
			>
				{children}
			</PopupRevealer>
		</RegisteredPopupWindow>
	)
}

function PopupRevealer({
	get_window,
	alignment,
	transition_type,
	children,
}: Pick<props<PopupWindowImpl, popup_props>, "transition_type" | "children"> & {
	get_window: () => PopupWindowImpl
	alignment: Accessor<align_config>
}) {
	const pick_alignment = <K extends keyof align_config>(key: K) =>
		alignment.as((config) => config[key])

	return (
		<Gtk.Revealer
			transitionDuration={options.transition.duration}
			transitionType={transition_type ?? pick_alignment("transition_type")}
			halign={pick_alignment("halign")}
			valign={pick_alignment("valign")}
			onNotifyChildRevealed={(self) => {
				const window = get_window()
				if (
					!self.get_child_revealed() &&
					!self.get_reveal_child() &&
					!window.requested_visible
				)
					window.perform_hide()
			}}
			$={(self) => {
				onMount(() => {
					const window = get_window()
					window.revealer = self
					if (window.get_visible()) window.reveal_content()
				})
			}}
		>
			{children}
		</Gtk.Revealer>
	)
}

function close_on_outside_click(
	window: PopupWindowImpl | undefined,
	x: number,
	y: number,
) {
	if (!window) return
	const content = window.revealer
	if (!content) return

	const [valid, rect] = content.compute_bounds(window)
	if (!valid || rect.contains_point(new Graphene.Point({ x, y }))) return

	window.hide()
}

const position_config: Record<position, align_config> = {
	center: { halign: CENTER, valign: CENTER, transition_type: CROSSFADE },
	"top-left": { halign: START, valign: START, transition_type: SLIDE_DOWN },
	"top-center": { halign: CENTER, valign: START, transition_type: SLIDE_DOWN },
	"top-right": { halign: END, valign: START, transition_type: SLIDE_DOWN },
	"center-left": {
		halign: START,
		valign: CENTER,
		transition_type: SLIDE_RIGHT,
	},
	"center-center": {
		halign: CENTER,
		valign: CENTER,
		transition_type: CROSSFADE,
	},
	"center-right": { halign: END, valign: CENTER, transition_type: SLIDE_LEFT },
	"bottom-left": { halign: START, valign: END, transition_type: SLIDE_UP },
	"bottom-center": { halign: CENTER, valign: END, transition_type: SLIDE_UP },
	"bottom-right": { halign: END, valign: END, transition_type: SLIDE_UP },
}

function is_position(value: unknown): value is position {
	return (
		typeof value === "string" &&
		Object.prototype.hasOwnProperty.call(position_config, value)
	)
}

function position_alignment(value: unknown): align_config {
	if (!is_position(value)) return position_config.center
	return position_config[value]
}

class PopupWindowImpl extends Astal.Window {
	revealer?: Gtk.Revealer
	declare requested_visible: boolean

	set_requested_visible(visible: boolean) {
		this.requested_visible = visible
		if (!visible) {
			this.hide()
			return
		}

		this.show()
		this.reveal_content()
	}

	reveal_content() {
		if (!this.revealer) return
		this.revealer.set_reveal_child(true)
	}

	override vfunc_show() {
		this.requested_visible = true
		super.vfunc_show()
		this.reveal_content()
	}

	override vfunc_hide() {
		this.requested_visible = false
		this.revealer?.set_reveal_child(false)
		if (!this.revealer?.get_mapped() && this.get_visible()) this.perform_hide()
	}

	perform_hide() {
		super.vfunc_hide()
		this.notify("visible")
	}
}

const RegisteredPopupWindow = GObject.registerClass(PopupWindowImpl)

export function toggle_window(name: string | undefined) {
	if (name == undefined) return
	const window = app.get_window(name)
	if (!window) return

	if (
		window.visible &&
		window instanceof PopupWindowImpl &&
		!window.requested_visible
	) {
		window.set_requested_visible(true)
		return
	}

	if (window.visible) window.hide()
	else window.show()
}

export type { PopupWindowImpl }
