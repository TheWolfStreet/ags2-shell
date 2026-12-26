import { type Accessor, createComputed, createMemo, type FCProps } from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import Pango from "gi://Pango"

import { idle } from "$lib/time"
import { held, parse_font } from "$lib/gtk"
import {
	create_texture_accessor,
	decode_size,
	blank_texture,
} from "$lib/textures"
import icons from "$lib/icons"
import { fit_two_lines, is_launcher_path } from "$lib/text"

import options, { scale_factor } from "$shell/options"

import { desktop_icon_metrics_of } from "../grid_geometry"
import type { desktop_file } from "../file_operations"
import type { desktop_drag_controller } from "../DragAndDrop"
import {
	desktop_clipboard,
	desktop_interaction,
	open_desktop_files,
} from "../desktop_model"
import { desktop_context_menu } from "./ContextMenu"

const { BUTTON_PRIMARY, BUTTON_SECONDARY, ModifierType } = Gdk
const { START, CENTER, END, FILL } = Gtk.Align
const { VERTICAL } = Gtk.Orientation
const { COVER } = Gtk.ContentFit
const empty_path_set = new Set<string>()
const label_chrome_px = 26

const selected_paths = createComputed(() => {
	const selected = desktop_interaction.selected()
	return selected.length > 0 ? new Set(selected) : empty_path_set
})

const cut_paths = createComputed(() => {
	const clipboard = desktop_clipboard()
	if (
		!clipboard ||
		clipboard.operation !== "cut" ||
		clipboard.paths.length === 0
	)
		return empty_path_set
	return new Set(clipboard.paths)
})

const icon_metrics = createComputed(() =>
	desktop_icon_metrics_of(options.desktop.iconSize(), scale_factor()),
)

export function supports_preview(file: desktop_file): boolean {
	return (
		file.content_type.startsWith("image/") ||
		Boolean(file.icon_file) ||
		/\.(avif|bmp|gif|heic|heif|ico|jpe?g|jxl|png|svg|tiff?|webp)$/i.test(
			file.path,
		)
	)
}

function rename_selection_end(name: string): number {
	const start = name.startsWith(".") ? 1 : 0
	const end = name.indexOf(".", start)
	if (end <= start) return -1
	return [...name.slice(0, end)].length
}

function ensure_rename_focus(editor: Gtk.Text, file: desktop_file): void {
	if (editor.editable && desktop_interaction.rename.path.peek() === file.path)
		focus_rename(editor)
}

function focus_rename(editor: Gtk.Text): void {
	editor.grab_focus()
	idle(() => {
		if (
			!editor.editable ||
			!editor.has_focus ||
			!desktop_interaction.rename.path.peek()
		)
			return

		const name = desktop_interaction.rename.value.peek()
		if (editor.get_text() !== name) editor.set_text(name)
		editor.select_region(0, rename_selection_end(name))
	})
}

function IconGraphic({
	file,
	size,
	preview,
	is_cut,
}: {
	file: desktop_file
	size: Accessor<number>
	preview: Accessor<Gdk.Paintable | null>
	is_cut: Accessor<boolean>
}) {
	const is_launcher = is_launcher_path(file.path)
	const paintable = preview.as((image) => image ?? blank_texture())
	const emblem_size = size.as((value) => Math.max(10, Math.round(value * 0.22)))
	return (
		<overlay
			class="desktop-icon-visual"
			widthRequest={size}
			heightRequest={size}
			halign={CENTER}
			valign={CENTER}
		>
			<box
				widthRequest={size}
				heightRequest={size}
				halign={CENTER}
				valign={CENTER}
			>
				<image
					visible={preview.as((image) => !image)}
					iconName={is_cut.as((cut) => (cut ? "edit-cut" : file.icon))}
					pixelSize={size}
					halign={CENTER}
					valign={CENTER}
					useFallback
				/>
				<Gtk.Picture
					class="desktop-icon-preview"
					visible={preview.as((image) => !!image)}
					paintable={paintable}
					widthRequest={size}
					heightRequest={size}
					halign={CENTER}
					valign={CENTER}
					contentFit={COVER}
					canShrink
				/>
			</box>
			<image
				$type="overlay"
				class="desktop-shortcut-emblem"
				visible={is_cut.as((cut) => is_launcher && !cut)}
				iconName={icons.ui.link}
				pixelSize={emblem_size}
				halign={START}
				valign={END}
			/>
		</overlay>
	)
}

const label_ruler = createMemo(() => {
	const scale = scale_factor()
	const { family, size } = parse_font(options.font())
	const font = new Pango.FontDescription()
	font.set_family(family)
	font.set_size(Math.max(1, Math.round(size * scale)) * Pango.SCALE)
	font.set_weight(Pango.Weight.MEDIUM)
	const layout = new Gtk.Label().create_pango_layout("")
	layout.set_font_description(font)

	const width = icon_metrics().cell_px - label_chrome_px * scale
	return (line: string) => {
		layout.set_text(line, -1)
		return layout.get_pixel_size()[0] <= width
	}
})

function IconLabel({ file }: { file: desktop_file }) {
	const is_inline_rename = desktop_interaction.rename.path.as(
		(path) => path === file.path,
	)
	const display_name = file.display_name ?? file.name
	const fitted = createMemo(() => fit_two_lines(display_name, label_ruler()))
	const edited_name = createComputed(() =>
		is_inline_rename() ? desktop_interaction.rename.value() : "",
	)
	return (
		<box
			class="desktop-icon-label"
			halign={is_inline_rename.as((renaming) => (renaming ? FILL : CENTER))}
			valign={START}
			overflow={Gtk.Overflow.HIDDEN}
		>
			<label
				visible={is_inline_rename.as((renaming) => !renaming)}
				label={fitted.as((label) => label.text)}
				tooltipText={fitted.as((label) =>
					label.shortened ? display_name : "",
				)}
				justify={Gtk.Justification.CENTER}
			/>
			<Gtk.Text
				class="desktop-icon-rename"
				visible={is_inline_rename}
				text={edited_name}
				xalign={0.5}
				hexpand
				halign={FILL}
				editable={is_inline_rename}
				canFocus={is_inline_rename}
				canTarget={is_inline_rename}
				onNotifyText={(self) => {
					if (is_inline_rename.peek())
						desktop_interaction.rename.set_value(self.get_text())
				}}
				onActivate={desktop_interaction.rename.commit}
				onNotifyEditable={(self) => {
					if (self.editable) {
						idle(() => ensure_rename_focus(self, file))
						return
					}

					self.select_region(0, 0)

					const root = self.get_root()
					if (root instanceof Gtk.Window && root.get_focus() === self)
						root.set_focus(null)
				}}
				onNotifyHasFocus={(self) => {
					if (
						self.has_focus ||
						desktop_interaction.rename.path.peek() !== file.path
					)
						return

					idle(() => {
						const root = self.get_root()
						if (
							self.get_mapped() &&
							root instanceof Gtk.Window &&
							root.is_active
						)
							ensure_rename_focus(self, file)
					})
				}}
				$={(self) => {
					self.connect("map", () => ensure_rename_focus(self, file))
				}}
			/>
		</box>
	)
}

export function DesktopIcon({
	file,
	monitor,
	monitor_id,
	drag,
}: FCProps<
	Gtk.Box,
	{
		file: desktop_file
		monitor: Gdk.Monitor
		monitor_id: Accessor<string>
		drag: desktop_drag_controller
	}
>) {
	const is_cut = createMemo(() => cut_paths().has(file.path))
	const previewable = supports_preview(file)

	const preview_texture = createComputed(() => {
		if (is_cut() || !previewable) return null
		return create_texture_accessor(
			file.icon_file ?? file.path,
			decode_size(icon_metrics().icon_px),
		)
	})

	const preview_paintable = createComputed(() => preview_texture()?.() ?? null)
	const icon_pixel_size = icon_metrics.as((metrics) => metrics.icon_px)

	const css_class = createMemo(() => {
		const classes = ["desktop-icon"]
		if (selected_paths().has(file.path)) classes.push("selected")
		const dragged = drag.dragged_paths()
		if (dragged.has(file.path)) {
			classes.push("dragging")
			if (dragged.size > 1) classes.push("drag-pack")
		}
		return classes.join(" ")
	})

	const clicks = icon_click_handlers(file, monitor, monitor_id)

	return (
		<box
			class={css_class}
			halign={START}
			valign={START}
			$={(self: Gtk.Widget) => {
				drag.attach_source(self, file.path, clicks.cancel_pending_selection)
			}}
		>
			<Gtk.GestureClick
				button={0}
				onPressed={clicks.on_press}
				onReleased={clicks.on_release}
			/>
			<box
				orientation={VERTICAL}
				hexpand
				vexpand
				valign={START}
				class="desktop-icon-inner"
			>
				<IconGraphic
					file={file}
					size={icon_pixel_size}
					preview={preview_paintable}
					is_cut={is_cut}
				/>
				<IconLabel file={file} />
			</box>
		</box>
	)
}

function icon_menu_click(
	file: desktop_file,
	monitor: Gdk.Monitor,
	monitor_id: Accessor<string>,
	gesture: Gtk.GestureClick,
): void {
	if (!desktop_interaction.selected.peek().includes(file.path))
		desktop_interaction.select([file.path])

	const event = gesture.get_current_event()
	if (!event) return

	const [success, x, y] = event.get_position()
	const shift = held(gesture.get_current_event_state(), ModifierType.SHIFT_MASK)
	if (!success) return

	desktop_context_menu.show({
		monitor,
		monitor_id: monitor_id.peek(),
		x,
		y,
		shift,
	})
}

function icon_click_handlers(
	file: desktop_file,
	monitor: Gdk.Monitor,
	monitor_id: Accessor<string>,
) {
	let selection_on_release: "single" | "deselect" | null = null

	function cancel_pending_selection(): void {
		selection_on_release = null
	}

	function select_click(gesture: Gtk.GestureClick): void {
		desktop_context_menu.hide()
		const state = gesture.get_current_event_state()
		const current = desktop_interaction.selected.peek()
		const selected = current.includes(file.path)

		if (held(state, ModifierType.CONTROL_MASK)) {
			if (selected) selection_on_release = "deselect"
			else desktop_interaction.select([...current, file.path])
			return
		}

		if (current.length > 1 && selected) {
			selection_on_release = "single"
			return
		}

		desktop_interaction.select([file.path])
	}

	function on_press(gesture: Gtk.GestureClick, press_count: number): void {
		const renamed_path = desktop_interaction.rename.path.peek()
		if (renamed_path === file.path) return

		if (renamed_path) desktop_interaction.rename.commit()

		const button = gesture.get_current_button()
		if (button === BUTTON_SECONDARY)
			icon_menu_click(file, monitor, monitor_id, gesture)
		if (button !== BUTTON_PRIMARY) return

		selection_on_release = null
		select_click(gesture)
		if (press_count === 2) void open_desktop_files([file.path])
	}

	function on_release(gesture: Gtk.GestureClick): void {
		if (gesture.get_current_button() !== BUTTON_PRIMARY) return

		if (selection_on_release === "single")
			desktop_interaction.select([file.path])
		if (selection_on_release === "deselect")
			desktop_interaction.select(
				desktop_interaction.selected
					.peek()
					.filter((path) => path !== file.path),
			)
		selection_on_release = null
	}
	return { on_press, on_release, cancel_pending_selection }
}
