import type { Accessor, CCProps } from "ags"
import { Gtk } from "ags/gtk4"

import Pango from "gi://Pango"

export type props<T extends Gtk.Widget, Props> = CCProps<T, Partial<Props>>

export const input_surface_css = "background: rgba(0, 0, 0, 0.01);"

export function held(state: number, mask: number): boolean {
	return (state & mask) !== 0
}

export function set_class(widget: Gtk.Widget, name: string, enabled: boolean) {
	if (enabled) widget.add_css_class(name)
	else widget.remove_css_class(name)
}

export function is_dialog_dismissed(error: unknown) {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === Gtk.DialogError.DISMISSED
	)
}

export type maybe_accessor<T> = Accessor<T> | T

export function is_accessor<T>(value: unknown): value is Accessor<T> {
	return typeof value === "function" && "peek" in value
}

export function read_value<T>(value: maybe_accessor<T>): T {
	return is_accessor(value) ? value() : value
}

export function peek_value<T>(value: maybe_accessor<T>): T {
	return is_accessor(value) ? value.peek() : value
}

export function parse_font(font: string): { family: string; size: number } {
	const description = Pango.FontDescription.from_string(font)
	return {
		family: description.get_family() || "Sans",
		size: description.get_size() / Pango.SCALE || 11,
	}
}

export function bind_stack_page(stack: Gtk.Stack, page: Accessor<string>) {
	function hide_inactive() {
		if (stack.transition_running) return

		for (
			let child = stack.get_first_child();
			child;
			child = child.get_next_sibling()
		)
			child.visible = child === stack.visible_child
	}

	function show() {
		const child = stack.get_child_by_name(page.peek())
		if (!child) return

		child.visible = true
		stack.visible_child = child
		hide_inactive()
	}

	const handler = stack.connect("notify::transition-running", hide_inactive)
	show()
	const unsubscribe = page.subscribe(show)
	return () => {
		unsubscribe()
		stack.disconnect(handler)
	}
}
