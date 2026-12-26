import app from "$lib/app"

import {
	type Accessor,
	createState,
	createBinding,
	createComputed,
	createMemo,
	createRoot,
	onCleanup,
} from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"
import { createPoll } from "ags/time"

import AstalNotifd from "gi://AstalNotifd"
import GLib from "gi://GLib"
import Pango from "gi://Pango"

import {
	seconds_per_day,
	seconds_per_hour,
	seconds_per_minute,
	timeout,
	unix_seconds,
} from "$lib/time"
import icons, { substitute_icon_name } from "$lib/icons"
import type { maybe_accessor } from "$lib/gtk"
import {
	classify_image_uri,
	create_texture_accessor,
	decode_size,
} from "$lib/textures"
import {
	notification_action_available,
	notification_daemon,
} from "$lib/notification_daemon"

import { notification_manager } from "$service/notification_history"
import { capture_kinds } from "$service/screen_capture"

import options, { scaled, slide_for_position } from "$shell/options"

import { PanelButton } from "../PanelButton"
import {
	create_entry_lifecycle,
	is_live,
	type entry_lifecycle,
} from "./notification_lifecycle"

const dismiss_step_ms = 50
const dismiss_start_jitter_ms = 100

export namespace Notifications {
	const { START, CENTER, END } = Gtk.Align
	const { HORIZONTAL, VERTICAL } = Gtk.Orientation
	const { WORD_CHAR } = Pango.WrapMode
	const { EXTERNAL, AUTOMATIC } = Gtk.PolicyType
	const { SLIDE_DOWN, SWING_RIGHT, SWING_DOWN } = Gtk.RevealerTransitionType
	const { EllipsizeMode } = Pango
	const { NORMAL } = Astal.Exclusivity
	const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor
	const list_limit = 50

	const pending = createBinding(notification_manager, "notifications")
	export const pending_count = createMemo(() => pending().length)

	export function Button() {
		return (
			<PanelButton
				target_window="datemenu"
				class="messages"
				visible={pending_count.as((count) => count > 0)}
				tooltipText={pending_count.as(
					(count) => `${count} pending notification${count === 1 ? "" : "s"}`,
				)}
			>
				<image iconName={icons.notifications.message} useFallback />
			</PanelButton>
		)
	}

	export function Window() {
		const anchor = options.notifications.position.as(anchor_for_position)
		const [popup_count, set_popup_count] = createState(0)
		return (
			<window
				visible={popup_count.as((count) => count > 0)}
				resizable={false}
				heightRequest={1}
				widthRequest={popup_width}
				name="notifications"
				class="notifications"
				application={app}
				exclusivity={NORMAL}
				anchor={anchor}
			>
				<scrolledwindow
					widthRequest={popup_width}
					hscrollbarPolicy={EXTERNAL}
					vscrollbarPolicy={AUTOMATIC}
					propagateNaturalHeight
				>
					<NotificationList
						on_count_changed={set_popup_count}
						transition_type={options.notifications.position.as(
							slide_for_position,
						)}
					/>
				</scrolledwindow>
			</window>
		)
	}

	export function animate_dismiss_all() {
		const queue = notification_daemon.get_notifications().sort(newest_first)
		function dismiss_from(index: number) {
			const notification = queue[index]
			if (is_live(notification)) notification.dismiss()
			if (index + 1 < queue.length)
				timeout(dismiss_step_ms, () => dismiss_from(index + 1))
		}

		if (queue.length)
			timeout(Math.random() * dismiss_start_jitter_ms, () => dismiss_from(0))
	}

	const popup_width = scaled(350)

	type notification_props = {
		notification: AstalNotifd.Notification
		state: entry_lifecycle
		persistent: boolean
		transition_type: maybe_accessor<Gtk.RevealerTransitionType>
	}

	type list_entry = {
		notification: AstalNotifd.Notification
		state: entry_lifecycle
		widget: Gtk.Widget
		dispose: () => void
		next?: AstalNotifd.Notification
	}

	type header_props = {
		notification: AstalNotifd.Notification
		image_path: string | null
		show_actions: Accessor<boolean>
		on_dismiss: () => void
	}

	type content_props = {
		notification: AstalNotifd.Notification
		image_path: string | null
		persistent: boolean
	}

	type preview_kind = "avatar" | "attachment" | "thumbnail"
	const preview_sizes: Record<preview_kind, { width: number; height: number }> =
		{
			avatar: { width: 48, height: 48 },
			attachment: { width: 260, height: 160 },
			thumbnail: { width: 75, height: 75 },
		}

	type actions_props = {
		actions: Array<{ label: string; id: string }>
		show_actions: Accessor<boolean>
		on_action_click: (action_id: string) => void
	}

	const minute_ticker = createPoll(0, 60_000, (tick) => tick + 1)

	function anchor_for_position(position: string) {
		const [vertical, horizontal] = position.split("-")
		const edge = vertical === "bottom" ? BOTTOM : TOP
		if (horizontal === "left") return edge | LEFT
		if (horizontal === "right") return edge | RIGHT
		return edge
	}

	function newest_first(
		left: AstalNotifd.Notification,
		right: AstalNotifd.Notification,
	) {
		return right.time - left.time
	}

	const urgency_class: Record<number, string> = {
		[AstalNotifd.Urgency.LOW]: "low",
		[AstalNotifd.Urgency.CRITICAL]: "critical",
	}

	function urgency(notification: AstalNotifd.Notification): string {
		return urgency_class[notification.urgency] ?? "normal"
	}

	function decode_markup_entities(text: string) {
		const named: Record<string, string> = {
			amp: "&",
			apos: "'",
			gt: ">",
			lt: "<",
			quot: '"',
		}
		return text.replace(
			/&(#(?:[xX][\da-fA-F]+|\d+)|amp|apos|gt|lt|quot);/g,
			(_entity, name: string) => {
				if (!name.startsWith("#")) return named[name]
				return decode_character_reference(name)
			},
		)
	}

	function decode_character_reference(reference: string) {
		const hexadecimal = reference[1]?.toLowerCase() === "x"
		const code_point = Number.parseInt(
			reference.slice(hexadecimal ? 2 : 1),
			hexadecimal ? 16 : 10,
		)
		if (!printable_code_point(code_point)) return "\uFFFD"
		return String.fromCodePoint(code_point)
	}

	function printable_code_point(code_point: number) {
		if (!Number.isInteger(code_point) || code_point > 0x10ffff) return false
		if (code_point >= 0x20) return true
		return code_point === 9 || code_point === 10 || code_point === 13
	}

	function body_text(body: string) {
		return decode_markup_entities(
			body
				.replace(
					/<img\b[^>]*>/gi,
					(tag) => tag.match(/\balt\s*=\s*(["'])(.*?)\1/i)?.[2] ?? "",
				)
				.replace(/<br\s*\/?>/gi, "\n")
				.replace(
					/<\/?(?:b|i|u|a|img|br|span|tt|s|small|big|sub|sup|strong|em|code|markup)(?:\s[^<>]*|\/)?>/gi,
					"",
				),
		)
	}

	function time_ago(time: number) {
		const diff = unix_seconds() - time
		if (diff < seconds_per_minute) return "now"
		if (diff < seconds_per_hour)
			return `${Math.floor(diff / seconds_per_minute)}m ago`
		if (diff < seconds_per_day)
			return `${Math.floor(diff / seconds_per_hour)}h ago`
		return `${Math.floor(diff / seconds_per_day)}d ago`
	}

	function Header({
		notification,
		image_path,
		show_actions,
		on_dismiss,
	}: header_props) {
		const app_icon = app_icon_name(notification, image_path)
		const app_name = app_label(notification)

		return (
			<box class="header">
				<image class="app-icon" iconName={app_icon} useFallback />
				<label
					class="app-name"
					hexpand
					xalign={0}
					maxWidthChars={24}
					ellipsize={EllipsizeMode.END}
					label={app_name}
				/>
				<label
					class="time"
					halign={END}
					label={minute_ticker(() => time_ago(notification.time))}
				/>
				<revealer
					revealChild={show_actions}
					transitionDuration={options.transition.duration}
					transitionType={SWING_RIGHT}
				>
					<button class="close-button" onClicked={on_dismiss}>
						<image
							iconName={icons.ui.close}
							halign={CENTER}
							valign={CENTER}
							useFallback
						/>
					</button>
				</revealer>
			</box>
		)
	}

	function fitted_size(
		texture: Gdk.Texture | null,
		width: number,
		height: number,
	) {
		if (!texture) return { width, height }

		const ratio = Math.min(
			width / texture.get_width(),
			height / texture.get_height(),
		)
		return {
			width: Math.max(1, Math.round(texture.get_width() * ratio)),
			height: Math.max(1, Math.round(texture.get_height() * ratio)),
		}
	}

	function natural_frame(texture: Gdk.Texture | null, width: number) {
		if (!texture) return Gdk.Paintable.new_empty(width, width)

		const longest = Math.max(texture.get_width(), texture.get_height())
		return Gdk.Paintable.new_empty(
			Math.round((texture.get_width() * width) / longest),
			Math.round((texture.get_height() * width) / longest),
		)
	}

	function Preview({
		image_path,
		kind,
	}: {
		image_path: string
		kind: preview_kind
	}) {
		const box = preview_sizes[kind]
		const width = scaled(box.width)
		const height = scaled(box.height)

		const texture = create_texture_accessor(
			image_path,
			decode_size(Math.max(box.width, box.height) * 2),
			"contain",
		)

		const fitted = createComputed(() =>
			kind === "avatar"
				? { width: width(), height: height() }
				: fitted_size(texture(), width(), height()),
		)

		const shape =
			kind === "attachment" ? (
				<Gtk.Picture
					paintable={createComputed(() => natural_frame(texture(), width()))}
					heightRequest={fitted.as((size) => size.height)}
					canShrink
				/>
			) : (
				<box
					widthRequest={fitted.as((size) => size.width)}
					heightRequest={fitted.as((size) => size.height)}
				/>
			)
		return (
			<overlay
				class={kind === "avatar" ? "avatar" : "preview"}
				halign={START}
				valign={CENTER}
				visible={texture.as((value) => value !== null)}
			>
				{shape}
				<Gtk.Picture
					$type="overlay"
					tooltipText={image_path}
					paintable={texture as unknown as Accessor<Gdk.Paintable>}
					canShrink
				/>
			</overlay>
		)
	}

	function Content({ notification, image_path, persistent }: content_props) {
		const full_body = body_text(notification.body)
		const body = persistent
			? full_body
			: full_body.replace(/\s+/g, (space) =>
					space.includes("\n") ? " " : space,
				)
		const kind = classify_preview(notification, image_path, persistent)
		const attachment = kind === "attachment"
		const preview = image_path ? (
			<Preview image_path={image_path} kind={kind} />
		) : null
		return (
			<box
				class={`content${persistent ? " history" : ""}`}
				orientation={attachment ? VERTICAL : HORIZONTAL}
			>
				{!attachment && preview}
				<box orientation={VERTICAL} hexpand>
					<label
						class="summary"
						wrap
						wrapMode={WORD_CHAR}
						maxWidthChars={28}
						hexpand
						xalign={0}
						tooltipText={notification.summary}
						label={notification.summary}
					/>
					{body && (
						<label
							class="body"
							wrap
							wrapMode={WORD_CHAR}
							maxWidthChars={28}
							lines={persistent ? -1 : 6}
							ellipsize={persistent ? EllipsizeMode.NONE : EllipsizeMode.END}
							hexpand
							xalign={0}
							label={body}
						/>
					)}
				</box>
				{attachment && preview}
			</box>
		)
	}

	function Actions({ actions, show_actions, on_action_click }: actions_props) {
		if (actions.length === 0) return <box visible={false} />

		const vertical = actions.length > 3
		return (
			<revealer
				revealChild={createComputed(
					() =>
						show_actions() &&
						actions.some(({ id }) => notification_action_available(id)),
				)}
				transitionDuration={options.transition.duration}
				transitionType={SWING_DOWN}
			>
				<box
					class={`actions ${vertical ? "vertical" : "horizontal"}`}
					orientation={vertical ? VERTICAL : HORIZONTAL}
				>
					{actions.map(({ label, id }) => (
						<button
							hexpand
							visible={createComputed(() => notification_action_available(id))}
							onClicked={() => {
								if (notification_action_available(id)) on_action_click(id)
							}}
						>
							<label label={label} wrap wrapMode={WORD_CHAR} xalign={0.5} />
						</button>
					))}
				</box>
			</revealer>
		)
	}

	function preview_path(notification: AstalNotifd.Notification) {
		const image = notification.get_image()
		if (!image || classify_image_uri(image) === "unknown") return null
		return image
	}

	function is_cached_image(image_path: string | null) {
		const cache = `${GLib.get_user_cache_dir()}/astal/notifd/`
		if (!image_path?.startsWith(cache)) return false
		return /^\d+\.png$/.test(image_path.slice(cache.length))
	}

	function is_avatar(
		notification: AstalNotifd.Notification,
		image_path: string | null,
	) {
		if (!is_cached_image(image_path)) return false
		return notification.get_category()?.startsWith("im.") === true
	}

	function classify_preview(
		notification: AstalNotifd.Notification,
		image_path: string | null,
		persistent: boolean,
	): preview_kind {
		if (is_avatar(notification, image_path)) return "avatar"
		if (persistent && !is_cached_image(image_path)) return "attachment"
		return "thumbnail"
	}

	function app_icon_name(
		notification: AstalNotifd.Notification,
		image_path: string | null,
	) {
		const image = notification.get_image()
		const named_image = image && !image_path ? image : ""
		return substitute_icon_name(
			notification.get_app_icon() ||
				named_image ||
				notification.get_desktop_entry() ||
				icons.fallback.notification,
			icons.fallback.notification,
		)
	}

	function app_label(notification: AstalNotifd.Notification) {
		const name =
			notification.get_app_name() ||
			notification.get_desktop_entry() ||
			"Notification"
		return name.toUpperCase()
	}

	function capture_directory(notification: AstalNotifd.Notification) {
		const capture = Object.values(capture_kinds).find(
			({ app_name, summary }) =>
				notification.get_app_name() === app_name &&
				notification.summary === summary,
		)
		return capture?.directory ?? null
	}

	function archived_capture(
		notification: AstalNotifd.Notification,
		persistent: boolean,
	) {
		if (!persistent) return false
		if (notification.time >= notification_manager.session_start) return false

		const directory = capture_directory(notification)
		if (!directory) return false
		if (notification.body.startsWith(directory)) return true
		return notification.get_image()?.startsWith(directory) === true
	}

	function labelled_actions(notification: AstalNotifd.Notification) {
		return notification
			.get_actions()
			.filter((action) => action.label?.trim())
			.map((action) => ({ label: action.label!, id: action.id }))
	}

	function Notification({
		notification,
		state,
		persistent,
		transition_type,
	}: notification_props) {
		const [show_actions, set_show_actions] = createState(false)
		const image_path = preview_path(notification)
		const actions = archived_capture(notification, persistent)
			? []
			: labelled_actions(notification)
		return (
			<revealer
				revealChild={state.visible}
				transitionDuration={options.transition.duration}
				transitionType={transition_type}
				onMap={state.on_map}
				onNotifyChildRevealed={(self) =>
					state.on_revealed_changed(self.get_child_revealed())
				}
			>
				<box
					class={`notification ${urgency(notification)}`}
					orientation={VERTICAL}
				>
					<Gtk.EventControllerMotion
						onEnter={() => {
							state.keep_alive()
							set_show_actions(true)
						}}
						onMotion={state.keep_alive}
						onLeave={() => {
							state.resume()
							set_show_actions(false)
						}}
					/>
					<Header
						notification={notification}
						image_path={image_path}
						show_actions={show_actions}
						on_dismiss={state.dismiss}
					/>
					<Content
						notification={notification}
						image_path={image_path}
						persistent={persistent}
					/>
					<Actions
						actions={actions}
						show_actions={show_actions}
						on_action_click={state.on_action_click}
					/>
				</box>
			</revealer>
		)
	}

	function create_list_reconciler(
		entries: list_entry[],
		show: (notification: AstalNotifd.Notification) => void,
		persistent: boolean,
	) {
		let reconciling = false
		return function reconcile() {
			if (!persistent || reconciling) return

			reconciling = true
			try {
				const desired = pending.peek()
				const desired_ids = new Set(desired.map(({ id }) => id))

				for (const entry of [...entries])
					if (!desired_ids.has(entry.notification.id)) entry.state.close()
				for (const notification of desired) show(notification)
			} finally {
				reconciling = false
			}
		}
	}

	function create_notification_entries(
		container: Gtk.Box,
		persistent: boolean,
		create_entry: (
			notification: AstalNotifd.Notification,
			on_exit: (entry: list_entry) => void,
		) => list_entry,
		on_count_changed?: (count: number) => void,
	) {
		const entries: list_entry[] = []

		function accepts(notification: AstalNotifd.Notification) {
			if (notification_manager.is_blacklisted(notification)) return false
			return persistent || !notification_manager.do_not_disturb
		}

		function entry_for(id: number) {
			return entries.find((entry) => entry.notification.id === id)
		}

		function retire(entry: list_entry) {
			entry.next = undefined
			entry.state.close()
		}

		function remove(entry: list_entry) {
			const index = entries.indexOf(entry)
			if (index < 0) return

			entries.splice(index, 1)
			entry.dispose()
			if (entry.next && is_live(entry.next)) show(entry.next)
			reconcile()
			on_count_changed?.(entries.length)
		}

		function mount(notification: AstalNotifd.Notification) {
			const older = entries.findIndex(
				(entry) => entry.notification.time <= notification.time,
			)
			const index = older < 0 ? entries.length : older
			const entry = create_entry(notification, remove)
			const previous = index > 0 ? entries[index - 1].widget : null

			container.insert_child_after(entry.widget, previous)
			entries.splice(index, 0, entry)
			on_count_changed?.(entries.length)
			const open = entries.filter((entry) => !entry.state.is_closing())
			if (open.length > list_limit) open[open.length - 1].state.close()
		}

		function show(notification: AstalNotifd.Notification) {
			const entry = entry_for(notification.id)
			if (!accepts(notification)) {
				if (entry) retire(entry)
				return
			}
			if (!entry) {
				mount(notification)
				return
			}
			if (entry.notification === notification && !entry.state.is_closing())
				return

			entry.next = notification
			entry.state.close()
		}

		const reconcile = create_list_reconciler(entries, show, persistent)
		return { entries, entry_for, retire, show, reconcile }
	}

	function watch_notification_list(
		list: ReturnType<typeof create_notification_entries>,
		persistent: boolean,
		on_count_changed?: (count: number) => void,
	) {
		const { entries, entry_for, retire, show, reconcile } = list

		function show_session_popups() {
			for (const notification of notification_daemon.get_notifications())
				if (notification.time >= notification_manager.session_start)
					show(notification)
		}

		const handlers = [
			notification_daemon.connect("notified", (_daemon, id: number) => {
				const notification = notification_daemon.get_notification(id)
				if (notification) show(notification)
			}),
			notification_daemon.connect("resolved", (_daemon, id: number) => {
				const entry = entry_for(id)
				if (entry) retire(entry)
				else reconcile()
			}),
		]

		const unsubscribe_blacklist = options.notifications.blacklist.subscribe(
			() => {
				if (persistent) return reconcile()

				for (const entry of [...entries])
					if (notification_manager.is_blacklisted(entry.notification))
						entry.state.close()
			},
		)

		if (persistent) reconcile()
		else show_session_popups()

		onCleanup(() => {
			for (const handler of handlers) notification_daemon.disconnect(handler)
			unsubscribe_blacklist()

			for (const entry of entries.splice(0)) entry.dispose()
			on_count_changed?.(0)
		})
	}

	export function NotificationList({
		persistent = false,
		transition_type = SLIDE_DOWN,
		on_count_changed,
	}: {
		persistent?: boolean
		transition_type?: maybe_accessor<Gtk.RevealerTransitionType>
		on_count_changed?: (count: number) => void
	}) {
		const container = (
			<box
				class={
					persistent ? "notification-list vertical" : "notifications-stack"
				}
				orientation={VERTICAL}
				valign={START}
			/>
		) as Gtk.Box

		function create_entry(
			notification: AstalNotifd.Notification,
			on_exit: (entry: list_entry) => void,
		) {
			const entry: list_entry = createRoot((dispose) => {
				const state = create_entry_lifecycle({
					notification,
					persistent,
					on_exit: () => on_exit(entry),
				})
				onCleanup(state.cleanup)

				const widget = (
					<Notification
						notification={notification}
						state={state}
						persistent={persistent}
						transition_type={transition_type}
					/>
				) as Gtk.Widget
				return {
					notification,
					state,
					widget,
					dispose: () => {
						container.remove(widget)
						dispose()
					},
				}
			})
			return entry
		}

		const list = create_notification_entries(
			container,
			persistent,
			create_entry,
			on_count_changed,
		)
		watch_notification_list(list, persistent, on_count_changed)
		return container
	}
}
