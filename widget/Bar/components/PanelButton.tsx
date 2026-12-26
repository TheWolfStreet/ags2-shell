import app from "$lib/app"

import { onCleanup } from "ags"
import { Gtk } from "ags/gtk4"

import { type props, set_class } from "$lib/gtk"
import { on_window_toggle } from "$lib/windowing"

import { toggle_window } from "widget/shared/PopupWindow"

const { CENTER } = Gtk.Align

function track_window_state(button: Gtk.Button, window_name: string) {
	const window = app.get_window(window_name)
	if (window) set_class(button, "active", window.is_visible())

	onCleanup(
		on_window_toggle(window_name, (visible) =>
			set_class(button, "active", visible),
		),
	)
}

export function PanelButton({
	target_window,
	class: class_name,
	onClicked: on_clicked = () => toggle_window(target_window),
	...props
}: Omit<props<Gtk.Button, Gtk.Button.ConstructorProps>, "name" | "class"> & {
	class?: string
	target_window?: string
}) {
	return (
		<button
			name={target_window}
			valign={CENTER}
			class={[target_window, class_name].filter(Boolean).join(" ")}
			canFocus={false}
			onClicked={on_clicked}
			{...props}
			$={(self) => {
				if (target_window) track_window_state(self, target_window)
			}}
		/>
	)
}
