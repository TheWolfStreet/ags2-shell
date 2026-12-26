import GObject, { getter, register } from "ags/gobject"

import AstalNotifd from "gi://AstalNotifd"
import Gio from "gi://Gio"
import GLib from "gi://GLib"

import { timeout, unix_seconds } from "$lib/time"
import {
	notification_daemon,
	notification_name_owner,
} from "$lib/notification_daemon"

import options from "$shell/options"

const display_limit = 50
const persist_keep = 50
const persist_trigger = 75
const prune_budget = 8
const coalesce_ms = 16
const prune_delay_ms = 250
const ownership_check_ms = 5000

@register()
class NotificationManager extends GObject.Object {
	declare static $gtype: GObject.GType<NotificationManager>

	#visible: AstalNotifd.Notification[] | null = null
	#coalesce_source_id: number | null = null
	#prune_source_id: number | null = null
	#pruning = false

	readonly session_start = unix_seconds()

	constructor() {
		super()
		notification_daemon.connect("notified", () => this.#on_store_changed())
		notification_daemon.connect("resolved", () => this.#on_store_changed())
		options.notifications.blacklist.subscribe(() => {
			this.#visible = null
			this.notify("notifications")
		})

		this.#schedule_prune()
		timeout(ownership_check_ms, () => {
			void this.#warn_if_not_daemon_owner()
		})
	}

	async #warn_if_not_daemon_owner(): Promise<void> {
		const owner = await notification_name_owner()
		if (!owner.ok) {
			console.debug(
				"notifications: Could not verify daemon bus ownership",
				owner.err,
			)
			return
		}

		const unique_name = Gio.DBus.session.get_unique_name()
		if (owner.value !== unique_name)
			console.warn(
				`notifications: The org.freedesktop.Notifications name is owned by ${owner.value}, not this shell (${unique_name})`,
			)
	}

	#on_store_changed(): void {
		this.#visible = null
		this.#schedule_prune()
		if (this.#coalesce_source_id !== null) return

		this.#coalesce_source_id = GLib.timeout_add(
			GLib.PRIORITY_DEFAULT,
			coalesce_ms,
			() => {
				this.#coalesce_source_id = null
				this.notify("notifications")
				return GLib.SOURCE_REMOVE
			},
		)
	}

	@getter(Array)
	get notifications(): AstalNotifd.Notification[] {
		this.#visible ??= notification_daemon
			.get_notifications()
			.filter((notification) => !this.is_blacklisted(notification))
			.sort((left, right) => right.time - left.time)
			.slice(0, display_limit)
		return this.#visible
	}

	is_blacklisted(notification: AstalNotifd.Notification): boolean {
		const blacklist = options.notifications.blacklist.peek()
		const name = notification.get_app_name()
		if (name && blacklist.includes(name)) return true

		const entry = notification.get_desktop_entry()
		if (name && !entry) return false
		return blacklist.includes(entry)
	}

	get do_not_disturb(): boolean {
		return notification_daemon.get_dont_disturb()
	}

	#schedule_prune(): void {
		if (this.#prune_source_id !== null) return

		this.#prune_source_id = GLib.timeout_add(
			GLib.PRIORITY_DEFAULT_IDLE,
			prune_delay_ms,
			() => {
				this.#prune_source_id = null
				this.#prune()
				return GLib.SOURCE_REMOVE
			},
		)
	}

	#prune(): void {
		const stored = notification_daemon
			.get_notifications()
			.filter((notification) => !notification.transient)
		const limit = this.#pruning ? persist_keep : persist_trigger
		if (stored.length <= limit) {
			this.#pruning = false
			return
		}

		const excess = stored
			.sort((left, right) => left.time - right.time)
			.slice(0, stored.length - persist_keep)
		for (const notification of excess.slice(0, prune_budget))
			notification.dismiss()

		this.#pruning = excess.length > prune_budget
		if (this.#pruning) this.#schedule_prune()
	}
}

export const notification_manager = new NotificationManager()
