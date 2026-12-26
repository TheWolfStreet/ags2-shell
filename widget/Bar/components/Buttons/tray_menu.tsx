import { Gtk } from "ags/gtk4"
import { onCleanup } from "ags"

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import AstalTray from "gi://AstalTray"

import { idle, type timer } from "$lib/time"
import icons from "$lib/icons"

import { create_animated_popover } from "widget/shared/animated_popover"

const { HORIZONTAL, VERTICAL } = Gtk.Orientation
const { RIGHT } = Gtk.PositionType
const { START, CENTER } = Gtk.Align

const string_variant = GLib.VariantType.new("s")
const max_menu_depth = 16
const max_menu_items = 200

const action_group_signals = [
	"action-added",
	"action-removed",
	"action-enabled-changed",
	"action-state-changed",
] as const

type menu_context = {
	action_group: Gio.ActionGroup | null
	close_root: () => void
	register: (cleanup: () => void) => void
	budget: { remaining: number }
	ancestors: Set<Gio.MenuModel>
}

function create_cleanups() {
	let pending: (() => void)[] = []
	return {
		add(cleanup: () => void) {
			pending.push(cleanup)
		},
		run() {
			for (const cleanup of pending) cleanup()
			pending = []
		},
	}
}

function attribute_string(
	model: Gio.MenuModel,
	index: number,
	attribute: string,
) {
	const value = model.get_item_attribute_value(index, attribute, string_variant)
	return value ? value.get_string()[0] : ""
}

function action_name(full_action: string) {
	const dot = full_action.indexOf(".")
	return dot >= 0 ? full_action.slice(dot + 1) : full_action
}

function owning_group(group: Gio.ActionGroup | null, name: string) {
	if (!group || !name || !group.has_action(name)) return null
	return group
}

function is_checked(
	group: Gio.ActionGroup,
	name: string,
	target: GLib.Variant | null,
) {
	const state = group.get_action_state(name)
	if (!state) return false
	if (target) return state.equal(target)
	return state.get_type_string() === "b" && state.get_boolean()
}

function menu_button() {
	const button = new Gtk.Button()
	button.add_css_class("model-item")
	return button
}

function menu_label(label: string) {
	return new Gtk.Label({
		label,
		useUnderline: true,
		xalign: 0,
		halign: START,
		hexpand: true,
	})
}

function check_icon() {
	const check = new Gtk.Image({ iconName: icons.ui.tick, valign: CENTER })
	check.add_css_class("check")
	return check
}

function build_item_button(
	model: Gio.MenuModel,
	index: number,
	context: menu_context,
) {
	const label = attribute_string(model, index, "label")
	const name = action_name(attribute_string(model, index, "action"))
	const target = model.get_item_attribute_value(index, "target", null)
	const group = owning_group(context.action_group, name)

	const button = menu_button()
	button.set_sensitive(!!group && group.get_action_enabled(name))

	const content = new Gtk.Box({ orientation: HORIZONTAL })
	if (group && is_checked(group, name, target)) content.append(check_icon())
	content.append(menu_label(label))
	button.set_child(content)

	button.connect("clicked", () => {
		group?.activate_action(name, target)
		context.close_root()
	})
	return button
}

function build_submenu_button(
	label: string,
	submodel: Gio.MenuModel,
	context: menu_context,
	depth: number,
) {
	const button = menu_button()
	button.add_css_class("submenu")

	const content = new Gtk.Box({ orientation: HORIZONTAL })
	content.append(menu_label(label))
	content.append(new Gtk.Image({ iconName: icons.ui.next, valign: CENTER }))
	button.set_child(content)

	const { popover, revealer, dispose } = create_animated_popover({
		position: RIGHT,
	})
	popover.set_parent(button)
	function close_root() {
		popover.popdown()
		context.close_root()
	}

	revealer.set_child(
		build_menu_box(submodel, { ...context, close_root }, depth + 1),
	)

	button.connect("clicked", () => popover.popup())
	context.register(dispose)
	return button
}

function append_entry(
	box: Gtk.Box,
	model: Gio.MenuModel,
	index: number,
	context: menu_context,
	depth: number,
) {
	const section = model.get_item_link(index, "section")
	if (section) {
		const previous = box.get_last_child()
		append_model(box, section, context, depth + 1)
		const next = previous?.get_next_sibling()
		if (previous && next && !(next instanceof Gtk.Separator))
			box.insert_child_after(new Gtk.Separator(), previous)
		return
	}

	const submenu = model.get_item_link(index, "submenu")
	if (submenu) {
		box.append(
			build_submenu_button(
				attribute_string(model, index, "label"),
				submenu,
				context,
				depth,
			),
		)
		return
	}

	box.append(build_item_button(model, index, context))
}

function append_model(
	box: Gtk.Box,
	model: Gio.MenuModel,
	context: menu_context,
	depth: number,
) {
	if (depth > max_menu_depth || context.ancestors.has(model)) return

	context.ancestors.add(model)
	const count = model.get_n_items()

	for (let index = 0; index < count && context.budget.remaining > 0; index++) {
		context.budget.remaining--
		append_entry(box, model, index, context, depth)
	}

	context.ancestors.delete(model)
}

function build_menu_box(
	model: Gio.MenuModel,
	context: menu_context,
	depth: number,
) {
	const box = new Gtk.Box({ orientation: VERTICAL })
	box.add_css_class("tray-menu")
	append_model(box, model, context, depth)
	return box
}

function build_root_menu(
	item: AstalTray.TrayItem,
	close_root: () => void,
	register: (cleanup: () => void) => void,
): Gtk.Box {
	const model = item.menuModel
	if (!model) return new Gtk.Box({ orientation: VERTICAL })

	return build_menu_box(
		model,
		{
			action_group: item.actionGroup,
			close_root,
			register,
			budget: { remaining: max_menu_items },
			ancestors: new Set(),
		},
		0,
	)
}

function watch_menu_model(
	model: Gio.MenuModel,
	mark_dirty: () => void,
	register: (cleanup: () => void) => void,
): void {
	const seen = new Set<Gio.MenuModel>()
	let remaining = max_menu_items

	function watch(current: Gio.MenuModel, depth: number) {
		if (depth > max_menu_depth || seen.has(current) || remaining <= 0) return

		seen.add(current)
		const handler = current.connect("items-changed", mark_dirty)
		register(() => current.disconnect(handler))

		for (
			let index = 0;
			index < current.get_n_items() && remaining > 0;
			index++
		) {
			remaining--
			for (const link of ["section", "submenu"]) {
				const child = current.get_item_link(index, link)
				if (child) watch(child, depth + 1)
			}
		}
	}

	watch(model, 0)
}

export function create_tray_menu_popover(item: AstalTray.TrayItem) {
	const { popover, revealer, dispose } = create_animated_popover()
	const menu_cleanups = create_cleanups()
	const model_cleanups = create_cleanups()
	const action_cleanups = create_cleanups()

	let dirty = true
	let rebuild_timer: timer | null = null

	function mark_dirty() {
		dirty = true
		if (!popover.get_mapped() || rebuild_timer) return

		rebuild_timer = idle(() => {
			rebuild_timer = null
			if (popover.get_mapped()) ensure_built()
		})
	}

	function rebuild() {
		menu_cleanups.run()
		revealer.set_child(
			build_root_menu(item, () => popover.popdown(), menu_cleanups.add),
		)
		dirty = false
	}

	function ensure_built() {
		if (!dirty) return

		rebuild()
		connect_model()
	}

	function connect_model() {
		model_cleanups.run()
		const model = item.menuModel
		if (model) watch_menu_model(model, mark_dirty, model_cleanups.add)
	}

	function connect_action_group() {
		action_cleanups.run()
		const group = item.actionGroup
		if (!group) return

		for (const signal of action_group_signals) {
			const handler = group.connect(signal, mark_dirty)
			action_cleanups.add(() => group.disconnect(handler))
		}
	}

	connect_action_group()

	const handlers = [
		item.connect("notify::menu-model", () => {
			model_cleanups.run()
			mark_dirty()
		}),
		item.connect("notify::action-group", () => {
			connect_action_group()
			mark_dirty()
		}),
	]

	onCleanup(() => {
		for (const handler of handlers) item.disconnect(handler)

		rebuild_timer?.cancel()
		model_cleanups.run()
		action_cleanups.run()
		menu_cleanups.run()
		dispose()
	})

	return { popover, ensure_built }
}
