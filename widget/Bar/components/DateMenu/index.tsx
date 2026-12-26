import app from "$lib/app"

import { Gtk } from "ags/gtk4"
import GObject from "ags/gobject"
import { createComputed, createMemo, createState, onCleanup } from "ags"
import { createPoll } from "ags/time"
import { readFile } from "ags/file"

import GLib from "gi://GLib"
import Graphene from "gi://Graphene"
import Gsk from "gi://Gsk"

import icons from "$lib/icons"
import { on_window_toggle } from "$lib/windowing"
import { attempt, log_error } from "$lib/result"
import { interval, type timer } from "$lib/time"

import options from "$shell/options"

import { Placeholder } from "widget/shared/Placeholder"
import { create_popup_position, PopupWindow } from "widget/shared/PopupWindow"

import { Notifications } from "../Notifications"
import { PanelButton } from "../PanelButton"

const uptime_refresh_ms = 60_000

class DateMenuColumns extends Gtk.Widget {
	declare notifications: Gtk.Widget
	declare separator: Gtk.Widget
	declare date: Gtk.Widget

	set_columns(
		notifications: Gtk.Widget,
		separator: Gtk.Widget,
		date: Gtk.Widget,
	) {
		this.notifications = notifications
		this.separator = separator
		this.date = date

		notifications.set_parent(this)
		separator.set_parent(this)
		date.set_parent(this)

		this.connect("notify::parent", () => {
			if (!this.get_parent())
				while (this.get_first_child()) this.get_first_child()!.unparent()
		})
	}

	side_width(width: number) {
		const [, separator] = this.separator.measure(Gtk.Orientation.HORIZONTAL, -1)
		return Math.max(0, Math.floor((width - separator) / 2))
	}

	override vfunc_measure(
		orientation: Gtk.Orientation,
		for_size: number,
	): [number, number, number, number] {
		if (orientation === Gtk.Orientation.HORIZONTAL) {
			const [minimum, natural] = this.date.measure(orientation, for_size)
			const [separator_minimum, separator_natural] = this.separator.measure(
				orientation,
				for_size,
			)
			return [
				2 * minimum + separator_minimum,
				2 * natural + separator_natural,
				-1,
				-1,
			]
		}

		const date_width = for_size < 0 ? -1 : this.side_width(for_size)
		const [minimum, natural] = this.date.measure(orientation, date_width)
		return [minimum, natural, -1, -1]
	}

	override vfunc_size_allocate(
		width: number,
		height: number,
		baseline: number,
	) {
		const side = this.side_width(width)
		this.notifications.measure(Gtk.Orientation.HORIZONTAL, height)
		this.notifications.measure(Gtk.Orientation.VERTICAL, side)

		this.notifications.allocate(side, height, baseline, null)
		this.separator.allocate(
			width - 2 * side,
			height,
			baseline,
			Gsk.Transform.new().translate(new Graphene.Point({ x: side, y: 0 })),
		)
		this.date.allocate(
			side,
			height,
			baseline,
			Gsk.Transform.new().translate(
				new Graphene.Point({ x: width - side, y: 0 }),
			),
		)
	}
}

const RegisteredDateMenuColumns = GObject.registerClass(DateMenuColumns)

export namespace DateMenu {
	const window_name = "datemenu"

	export function Button() {
		return (
			<PanelButton target_window={window_name} halign={CENTER}>
				<label valign={CENTER} label={bar_clock} />
			</PanelButton>
		)
	}

	export function Window() {
		return (
			<PopupWindow
				name={window_name}
				application={app}
				layout={create_popup_position(options.datemenu.position)}
				attach_to_bar
			>
				<box class="datemenu horizontal">
					<Columns />
				</box>
			</PopupWindow>
		) as Gtk.Window
	}

	function Columns() {
		const columns = new RegisteredDateMenuColumns()
		columns.set_columns(
			(<NotifyColumn />) as Gtk.Widget,
			(<Gtk.Separator orientation={VERTICAL} />) as Gtk.Widget,
			(<DateColumn />) as Gtk.Widget,
		)
		return columns
	}

	const clock = createPoll<GLib.DateTime>(
		GLib.DateTime.new_now_local(),
		1000,
		() => GLib.DateTime.new_now_local(),
	)

	const bar_clock = createMemo(
		() => clock().format(options.bar.date.format()) ?? "",
	)

	function format_uptime(minutes: number) {
		const hours = Math.floor(minutes / 60)
		const rest = String(minutes % 60).padStart(2, "0")
		return `uptime: ${hours}:${rest}`
	}

	function read_uptime_minutes() {
		return attempt(() =>
			Math.floor(Number(readFile("/proc/uptime").split(" ")[0]) / 60),
		)
	}

	function ClearButton() {
		const trash_icon = Notifications.pending_count.as(
			(count) => icons.trash[count ? "full" : "empty"],
		)
		return (
			<button
				onClicked={Notifications.animate_dismiss_all}
				sensitive={Notifications.pending_count.as((count) => count > 0)}
				valign={CENTER}
			>
				<box>
					<label label="Clear" />
					<image iconName={trash_icon} useFallback />
				</box>
			</button>
		)
	}

	function Header() {
		return (
			<box class="notifications-header">
				<label label="Notifications" hexpand xalign={0} />
				<ClearButton />
			</box>
		)
	}

	function NotifyColumn() {
		const no_notifications = Notifications.pending_count.as(
			(count) => count === 0,
		)
		return (
			<box class="notifications" orientation={VERTICAL} vexpand>
				<Header />
				<Gtk.ScrolledWindow
					class="notification-scrollable"
					hscrollbarPolicy={NEVER}
				>
					<box vexpand orientation={VERTICAL}>
						<Notifications.NotificationList persistent />
						<revealer
							revealChild={no_notifications}
							transitionDuration={options.transition.duration}
						>
							<Placeholder
								icon_name={icons.notifications.silent}
								label="No new notifications"
							/>
						</revealer>
					</box>
				</Gtk.ScrolledWindow>
			</box>
		)
	}

	function DateColumn() {
		let day = GLib.DateTime.new_now_local().format("%F")
		const [uptime, set_uptime] = createState(0)
		const [shown, set_shown] = createState(false)
		let uptime_timer: timer | null = null

		function update() {
			const minutes = read_uptime_minutes()
			if (!log_error(minutes, "datemenu.uptime: Failed to read uptime")) return

			if (Number.isFinite(minutes.value)) set_uptime(minutes.value)
		}

		const unsubscribe = on_window_toggle(window_name, (visible) => {
			uptime_timer?.cancel()
			uptime_timer = null
			set_shown(visible)
			if (visible) uptime_timer = interval(uptime_refresh_ms, update)
		})

		onCleanup(() => {
			uptime_timer?.cancel()
			unsubscribe()
		})
		return (
			<box class="date-column vertical" orientation={VERTICAL}>
				<box class="clock-box" orientation={VERTICAL}>
					<label
						class="clock"
						label={createComputed(() =>
							shown() ? (clock().format("%H:%M") ?? "") : "",
						)}
					/>
					<label class="uptime" label={uptime(format_uptime)} />
				</box>
				<box class="calendar" hexpand>
					<Gtk.Calendar
						halign={CENTER}
						onMap={(self) => {
							const now = GLib.DateTime.new_now_local()
							const today = now.format("%F")
							if (day === today) return

							if (self.get_date().format("%F") === day) self.select_day(now)
							day = today
						}}
					/>
				</box>
			</box>
		)
	}

	const { CENTER } = Gtk.Align
	const { NEVER } = Gtk.PolicyType
	const { VERTICAL } = Gtk.Orientation
}
