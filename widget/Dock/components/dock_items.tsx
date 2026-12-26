import {
	type Accessor,
	createBinding,
	createComputed,
	createMemo,
	createState,
} from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"

import AstalApps from "gi://AstalApps"
import AstalHyprland from "gi://AstalHyprland"

import { timeout } from "$lib/time"
import icons, { client_icon_name } from "$lib/icons"
import { log_error_async } from "$lib/result"
import {
	close_client,
	create_window_client_list,
	focused_window_client,
	focus_client,
	focus_client_and_toggle_fullscreen,
} from "$lib/windowing"
import { client_identity, match_client_app } from "$lib/app_matching"
import { launch_app } from "$lib/app_launch"

import { applications } from "$service/application_catalog"

import options, { shows_favorites } from "$shell/options"

import { ApplicationIcon } from "widget/shared/ApplicationIcon"
import type { position } from "widget/shared/PopupWindow"

import * as Trash from "./trash"

export type dock_side = "left" | "bottom"

type dock_item =
	| {
			kind: "group"
			clients: AstalHyprland.Client[]
			app_class: string
			icon?: string
	  }
	| { kind: "favorite"; app: AstalApps.Application }
	| { kind: "separator" }
	| { kind: "trash" }

const { HORIZONTAL, VERTICAL } = Gtk.Orientation
const { CENTER } = Gtk.Align
const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor
const launch_animation_ms = 250

export const side_config: Record<
	dock_side,
	{
		anchor: Astal.WindowAnchor
		layout: position
		orientation: Gtk.Orientation
		cross_orientation: Gtk.Orientation
		class: string
		dots_first: boolean
	}
> = {
	left: {
		anchor: LEFT | TOP | BOTTOM,
		layout: "center-left",
		orientation: VERTICAL,
		cross_orientation: HORIZONTAL,
		class: "dock-vertical",
		dots_first: true,
	},
	bottom: {
		anchor: BOTTOM | LEFT | RIGHT,
		layout: "bottom-center",
		orientation: HORIZONTAL,
		cross_orientation: VERTICAL,
		class: "dock-horizontal",
		dots_first: false,
	},
}

type running_group = {
	clients: AstalHyprland.Client[]
	app: AstalApps.Application | null
}

function app_entry(app: AstalApps.Application | null | undefined) {
	return app?.get_entry() ?? null
}

type client_match = { app_class: string; match: AstalApps.Application | null }

function group_running_clients(
	running: AstalHyprland.Client[],
): Map<string, running_group> {
	const { catalog, matches } = catalog_matches()
	const groups = new Map<string, running_group>()

	for (const client of running) {
		let resolved = matches.get(client)
		if (!resolved) {
			resolved = createMemo(() => {
				const identity = client_identity(client)
				return {
					app_class: identity.class,
					match: match_client_app(catalog, identity),
				}
			})
			matches.set(client, resolved)
		}

		const { app_class, match } = resolved()
		const group = groups.get(app_class)
		if (group) {
			group.clients.push(client)
			if (app_entry(group.app) !== app_entry(match)) group.app = null
		} else {
			groups.set(app_class, { clients: [client], app: match })
		}
	}
	return groups
}

function group_item(app_class: string, group: running_group): dock_item {
	return {
		kind: "group",
		clients: group.clients,
		app_class,
		icon: group.app?.get_icon_name() || undefined,
	}
}

function favorite_items(
	favorites: AstalApps.Application[],
	groups: Map<string, running_group>,
): dock_item[] {
	const items: dock_item[] = []
	if (!favorites.length) return items

	const by_entry = new Map<string, string>()
	for (const [app_class, group] of groups) {
		const entry = group.app?.get_entry()
		if (entry && !by_entry.has(entry)) by_entry.set(entry, app_class)
	}

	for (const favorite of favorites) {
		const entry = favorite.get_entry()
		const app_class = by_entry.get(entry)
		if (app_class === undefined) {
			items.push({ kind: "favorite", app: favorite })
			continue
		}

		items.push(group_item(app_class, groups.get(app_class)!))
		by_entry.delete(entry)
	}
	return items
}

function same_item(item: dock_item, previous: dock_item) {
	if (item.kind === "separator" || item.kind === "trash")
		return previous.kind === item.kind
	if (item.kind === "favorite")
		return previous.kind === "favorite" && item.app === previous.app
	return (
		previous.kind === "group" &&
		item.app_class === previous.app_class &&
		item.icon === previous.icon &&
		item.clients.length === previous.clients.length &&
		item.clients.every((client, i) => client === previous.clients[i])
	)
}

const running_clients = create_window_client_list(options.bar.taskbar.exclusive)
const favorite_apps = createBinding(applications, "favorites")
const all_apps = createBinding(applications, "list")

const catalog_matches = createComputed(() => ({
	catalog: all_apps(),
	matches: new WeakMap<AstalHyprland.Client, Accessor<client_match>>(),
}))

const raw_items = createComputed((): dock_item[] => {
	if (options.taskbar.location() !== "dock") return []

	const running = running_clients()
	const groups = group_running_clients(running)
	const items: dock_item[] = []

	if (shows_favorites(options.favorites.location(), "dock"))
		items.push(...favorite_items(favorite_apps(), groups))
	const pinned_classes = new Set(
		items.flatMap((item) => (item.kind === "group" ? [item.app_class] : [])),
	)
	for (const [app_class, group] of groups) {
		if (pinned_classes.has(app_class)) continue
		items.push(group_item(app_class, group))
	}

	if (options.dock.trash()) {
		if (items.length > 0) items.push({ kind: "separator" })
		items.push({ kind: "trash" })
	}
	return items
})

function item_key(item: dock_item) {
	if (item.kind === "group") return "group:" + item.app_class
	if (item.kind === "favorite") return item.app
	return item.kind
}

export function create_dock_items() {
	let previous_items: dock_item[] = []
	return createMemo(
		() => {
			const by_key = new Map(
				previous_items.map((item) => [item_key(item), item]),
			)
			const stable_items = raw_items().map((item) => {
				const previous = by_key.get(item_key(item))
				if (previous && same_item(item, previous)) return previous
				return item
			})
			previous_items = stable_items
			return stable_items
		},
		{
			equals: (a, b) =>
				a.length === b.length && a.every((item, index) => item === b[index]),
		},
	)
}

function DockIconBox({
	side,
	children,
}: {
	side: dock_side
	children: JSX.Element | JSX.Element[]
}) {
	return (
		<box
			class={`dock-icon ${side_config[side].class}`}
			orientation={side_config[side].cross_orientation}
			halign={CENTER}
		>
			{children}
		</box>
	)
}

function GroupedIcon({
	group,
	icon_size,
	side,
}: {
	group: Extract<dock_item, { kind: "group" }>
	icon_size: Accessor<number>
	side: dock_side
}) {
	const { clients, app_class } = group
	const is_focused = focused_window_client.as(
		(current_client) =>
			current_client != null &&
			clients.some((client) => client.address === current_client.address),
	)

	const tooltip_text =
		clients.length === 1
			? createBinding(clients[0], "title").as((title) => title || app_class)
			: `${app_class} (${clients.length} windows)`

	function window_dots() {
		return (
			<box
				class="window-dots"
				orientation={side_config[side].orientation}
				halign={CENTER}
				valign={CENTER}
			>
				{Array.from({ length: Math.min(clients.length, 3) }, () => (
					<box
						class={is_focused.as((focused) =>
							focused ? "window-dot focused" : "window-dot",
						)}
						halign={CENTER}
						valign={CENTER}
					/>
				))}
			</box>
		)
	}

	function focus_next() {
		const current_client = focused_window_client.peek()
		const current_index = current_client
			? clients.findIndex((client) => client.address === current_client.address)
			: -1
		void focus_client(clients[(current_index + 1) % clients.length])
	}
	return (
		<DockIconBox side={side}>
			{side_config[side].dots_first ? window_dots() : <></>}
			<button class="app-button" tooltipText={tooltip_text} canFocus={false}>
				<Gtk.GestureClick
					button={0}
					onPressed={(gesture) => {
						const button = gesture.get_current_button()
						if (button === Gdk.BUTTON_PRIMARY) focus_next()
						if (button === Gdk.BUTTON_SECONDARY)
							void focus_client_and_toggle_fullscreen(clients[0])
						if (button === Gdk.BUTTON_MIDDLE)
							for (const client of clients) void close_client(client)
						gesture.reset()
					}}
				/>
				<ApplicationIcon
					icon={client_icon_name(group.icon, app_class)}
					size={icon_size}
				/>
			</button>
			{side_config[side].dots_first ? <></> : window_dots()}
		</DockIconBox>
	)
}

function FavoriteIcon({
	app: favorite,
	icon_size,
	side,
}: {
	app: AstalApps.Application
	icon_size: Accessor<number>
	side: dock_side
}) {
	const [launching, set_launching] = createState(false)
	return (
		<DockIconBox side={side}>
			<button
				class={launching.as((value) =>
					value ? "app-button launching" : "app-button",
				)}
				tooltipText={favorite.get_name()}
				canFocus={false}
				onClicked={() => {
					set_launching(true)
					log_error_async(
						launch_app(favorite),
						"dock: Could not launch application",
					)
					timeout(launch_animation_ms, () => set_launching(false))
				}}
			>
				<ApplicationIcon icon={favorite.get_icon_name()} size={icon_size} />
			</button>
		</DockIconBox>
	)
}

function TrashIcon({
	icon_size,
	side,
}: {
	icon_size: Accessor<number>
	side: dock_side
}) {
	return (
		<DockIconBox side={side}>
			<button
				class="app-button"
				tooltipText="Trash"
				canFocus={false}
				onClicked={Trash.open_trash}
			>
				<image
					halign={CENTER}
					valign={CENTER}
					iconName={Trash.has_items.as((has_items) =>
						has_items ? icons.trash_detailed.full : icons.trash_detailed.empty,
					)}
					pixelSize={icon_size}
					useFallback
				/>
			</button>
		</DockIconBox>
	)
}

export function render_dock_item(
	item: dock_item,
	side: dock_side,
	icon_size: Accessor<number>,
) {
	switch (item.kind) {
		case "group":
			return <GroupedIcon group={item} icon_size={icon_size} side={side} />
		case "favorite":
			return <FavoriteIcon app={item.app} icon_size={icon_size} side={side} />
		case "trash":
			return <TrashIcon icon_size={icon_size} side={side} />
		case "separator":
			if (side === "left")
				return <Gtk.Separator class="dock-separator" orientation={HORIZONTAL} />
			return (
				<Gtk.Separator
					class="dock-separator"
					orientation={VERTICAL}
					valign={CENTER}
					heightRequest={icon_size}
				/>
			)
	}
}
