import { createComputed } from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import GObject from "gi://GObject"
import Pango from "gi://Pango"

import icons from "$lib/icons"
import { hex_byte } from "$lib/colors"
import { attempt, log_error } from "$lib/result"
import { is_dialog_dismissed, read_value, type maybe_accessor } from "$lib/gtk"
import type { Opt } from "$lib/option_schema"
import { icon_tooltip } from "$lib/text"

import { choose_icon } from "widget/shared/icon_picker_dialog"

const { CENTER } = Gtk.Align
const { FONT } = Gtk.FontLevel
const { RGBA } = Gdk
const { FontDescription, FontFamily, FontFace, SCALE } = Pango

type enum_value = string | number

export type setter_props = {
	opt: Opt<any>
	choices?: maybe_accessor<readonly enum_value[]>
}

type enum_setter_props = {
	opt: Opt<any>
	choices: maybe_accessor<readonly enum_value[]>
}

function is_regular_font(item: GObject.Object) {
	if (item instanceof FontFamily) return true
	if (!(item instanceof FontFace)) return false

	const face_name = item.get_face_name().toLowerCase()
	return face_name === "regular" || face_name === "normal"
}

function create_font_dialog() {
	const filter = new Gtk.CustomFilter()
	filter.set_filter_func(is_regular_font)
	const dialog = new Gtk.FontDialog()
	dialog.set_filter(filter)
	return dialog
}

const font_dialog = create_font_dialog()
const color_dialog = new Gtk.ColorDialog()

function channel_hex(channel: number) {
	return hex_byte(Math.round(255 * channel))
}

function to_hex({ red, green, blue }: Gdk.RGBA) {
	return `#${[red, green, blue].map(channel_hex).join("")}`
}

function EnumSetter({ opt, choices }: enum_setter_props) {
	const available = createComputed(() => read_value(choices).length > 0)
	function step(dir: 1 | -1) {
		const list = read_value(choices)
		if (!list.length) return

		const current_index = list.findIndex((value) => value === opt.peek())
		if (current_index < 0) {
			opt.set(list[0])
			return
		}

		opt.set(list[(current_index + dir + list.length) % list.length])
	}
	return (
		<box class="enum-setter" sensitive={available}>
			<label
				label={createComputed(() =>
					available() ? String(opt()) : "Unavailable",
				)}
			/>
			<button sensitive={available} onClicked={() => step(-1)}>
				<image iconName={icons.ui.arrow.left} />
			</button>
			<button sensitive={available} onClicked={() => step(1)}>
				<image iconName={icons.ui.arrow.right} />
			</button>
		</box>
	)
}

function FontSetter({ opt }: { opt: Opt<any> }) {
	function store_font(self: Gtk.FontDialogButton) {
		const desc = self.get_font_desc()
		if (!desc) return

		opt.set(`${desc.get_family()} ${desc.get_size() / SCALE}`)
	}
	return (
		<Gtk.FontDialogButton
			class="setting-setter"
			valign={CENTER}
			tooltipText="Select a font"
			useSize
			level={FONT}
			dialog={font_dialog}
			fontDesc={createComputed(() =>
				FontDescription.from_string(String(opt())),
			)}
			onNotifyFontDesc={store_font}
		/>
	)
}

function ColorSetter({ opt }: { opt: Opt<any> }) {
	function choose_color(self: Gtk.Button) {
		const initial = new RGBA()
		initial.parse(String(opt.peek()))

		const root = self.get_root()
		color_dialog.choose_rgba(
			root instanceof Gtk.Window ? root : null,
			initial,
			null,
			(_source, response) => {
				const chosen = attempt(() =>
					opt.set(to_hex(color_dialog.choose_rgba_finish(response))),
				)
				if (!chosen.ok && !is_dialog_dismissed(chosen.err))
					log_error(chosen, "settings.color_dialog: Failed to choose color")
			},
		)
	}
	return (
		<button
			class="color-setter"
			valign={CENTER}
			tooltipText="Select a color"
			onClicked={choose_color}
		>
			<box
				class="color-swatch"
				css={opt.as((value) => `background-color: ${String(value)};`)}
			/>
		</button>
	)
}

function IconSetter({ opt }: { opt: Opt<any> }) {
	const name = opt.as((value) => String(value))
	return (
		<button
			class="icon-setter"
			valign={CENTER}
			tooltipText={name.as(icon_tooltip)}
			onClicked={(self) => choose_icon(self, (icon) => opt.set(icon))}
		>
			<image iconName={name} useFallback />
		</button>
	)
}

function NumberSetter({ opt }: { opt: Opt<any> }) {
	const { min, max } = opt.bounds()
	return (
		<Gtk.SpinButton
			valign={CENTER}
			adjustment={
				new Gtk.Adjustment({
					lower: min,
					upper: max,
					stepIncrement: 1,
					pageIncrement: 5,
				})
			}
			numeric
			value={opt.as((value) => Number(value))}
			onValueChanged={(self) => opt.set(self.value)}
		/>
	)
}

function TextSetter({ opt }: { opt: Opt<any> }) {
	return (
		<entry
			valign={CENTER}
			tooltipText="Enter text"
			text={opt.as((value) => String(value))}
			onNotifyText={(self) => {
				if (!opt.set(self.get_text()).ok) self.set_text(String(opt.peek()))
			}}
		/>
	)
}

function SwitchSetter({ opt }: { opt: Opt<any> }) {
	return (
		<switch
			valign={CENTER}
			state={opt.as((value) => Boolean(value))}
			active={opt.as((value) => Boolean(value))}
			onNotifyState={(self) => opt.set(self.get_state())}
		/>
	)
}

export function Setter({ opt, choices }: setter_props) {
	const editor = choices ? "enum" : opt.editor()

	switch (editor) {
		case "number":
			return <NumberSetter opt={opt} />
		case "string":
			return <TextSetter opt={opt} />
		case "enum":
			return <EnumSetter opt={opt} choices={choices ?? opt.choices() ?? []} />
		case "boolean":
			return <SwitchSetter opt={opt} />
		case "font":
			return <FontSetter opt={opt} />
		case "color":
			return <ColorSetter opt={opt} />
		case "icon":
			return <IconSetter opt={opt} />
	}
}
