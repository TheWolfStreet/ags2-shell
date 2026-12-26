import app from "$lib/app"

import {
	type Accessor,
	createBinding,
	createComputed,
	createRoot,
	createState,
	For,
	onCleanup,
} from "ags"
import { Gtk } from "ags/gtk4"

import AstalApps from "gi://AstalApps"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import Pango from "gi://Pango"

import { debounce, idle } from "$lib/time"
import {
	attempt,
	confirmed,
	err,
	log_error,
	ok,
	type result,
} from "$lib/result"
import icons from "$lib/icons"
import { bind_stack_page, is_dialog_dismissed } from "$lib/gtk"
import { base_name, icon_tooltip, normalize_query } from "$lib/text"
import { ensure_window } from "$lib/windowing"

import { applications } from "$service/application_catalog"

import { ApplicationIcon } from "widget/shared/ApplicationIcon"
import { IconPicker } from "widget/shared/IconPicker"
import { Placeholder } from "widget/shared/Placeholder"

import { create_desktop_entry, desktop_interaction } from "../desktop_model"

const { CENTER, FILL } = Gtk.Align
const { HORIZONTAL, VERTICAL } = Gtk.Orientation
const { SLIDE_LEFT_RIGHT } = Gtk.StackTransitionType
const { EllipsizeMode } = Pango
const window_name = "desktop-launcher-creator"

type creator_page = "form" | "applications" | "locations" | "icons"

type creator_target = "custom" | "application" | "location"

type volume_option = {
	key: string
	volume: Gio.Volume
	name: string
	detail: string
	icon: Gio.Icon
	target: string
	can_mount: boolean
}

const command_check_delay_ms = 250
const volume_signals = [
	"volume-added",
	"volume-removed",
	"volume-changed",
	"mount-added",
	"mount-removed",
	"mount-changed",
]

const special_folder_icons: [GLib.UserDirectory, string][] = [
	[GLib.UserDirectory.DIRECTORY_DESKTOP, "folder-desktop"],
	[GLib.UserDirectory.DIRECTORY_DOCUMENTS, "folder-documents"],
	[GLib.UserDirectory.DIRECTORY_DOWNLOAD, "folder-download"],
	[GLib.UserDirectory.DIRECTORY_MUSIC, "folder-music"],
	[GLib.UserDirectory.DIRECTORY_PICTURES, "folder-pictures"],
	[GLib.UserDirectory.DIRECTORY_PUBLIC_SHARE, "folder-public"],
	[GLib.UserDirectory.DIRECTORY_TEMPLATES, "folder-templates"],
	[GLib.UserDirectory.DIRECTORY_VIDEOS, "folder-videos"],
]

export namespace DesktopLauncherCreator {
	export function open(monitor_id: string) {
		cancel_pending()
		clear_form()
		set_target_monitor(monitor_id)
		ensure_window(window_name, DesktopLauncherCreator.Window)?.present()
	}

	export function Window() {
		const volumes = watch_volumes()
		const catalog = watch_applications(select_application)

		const command_directory = watch_command_directory()

		const directory_target = createComputed(
			() => target_kind() === "location" || command_directory(),
		)

		const show_application_options = directory_target.as(
			(directory) => !directory,
		)

		const header_title = page.as((current) => {
			if (current === "applications") return "Choose a Target"
			if (current === "locations") return "Choose a Folder or Disk"
			if (current === "icons") return "Choose an Icon"
			return "Create a Desktop Launcher"
		})

		return (
			<Gtk.Window
				title="Create Launcher"
				name={window_name}
				class="desktop-launcher-creator"
				application={app}
				defaultWidth={600}
				defaultHeight={640}
				heightRequest={640}
				hideOnClose
				iconName={icons.fallback.app}
				$={(self) => {
					self.connect("hide", () => {
						cancel_pending()
						volumes.clear_mount()
					})
				}}
			>
				<box orientation={VERTICAL}>
					<centerbox class="header">
						<button
							$type="start"
							class="back"
							visible={page.as((current) => current !== "form")}
							onClicked={() => set_page("form")}
						>
							<image iconName={icons.ui.previous} />
						</button>
						<label $type="center" class="title" label={header_title} />
						<button $type="end" class="close" onClicked={hide_creator}>
							<image iconName={icons.ui.close} />
						</button>
					</centerbox>

					<LauncherPages
						catalog={catalog}
						volumes={volumes}
						show_application_options={show_application_options}
					/>
				</box>
			</Gtk.Window>
		)
	}
}

function select_application(application: AstalApps.Application) {
	set_application_label(application.get_name())
	set_name(application.get_name())
	set_comment(application.get_description() || "")
	set_command(application.get_executable() || "")
	set_icon(application.get_icon_name() || "application-x-executable")
	set_working_directory(application.get_key("Path") || "")
	set_terminal(application.get_key("Terminal")?.toLowerCase() === "true")
	set_target_kind("application")
	set_page("form")
}

function select_another_application() {
	choose_path(
		"Choose application",
		(path) => {
			const fallback_name = base_name(path) || "Application"
			set_application_label(fallback_name)
			if (!name.peek().trim()) set_name(fallback_name)
			set_command(quote_exec_argument(path))
			if (!icon.peek().trim()) set_icon("application-x-executable")
			set_target_kind("application")
			set_page("form")
		},
		application_filter,
	)
}

function create_selector_navigation(
	catalog: ReturnType<typeof watch_applications>,
	volumes: ReturnType<typeof watch_volumes>,
) {
	function open_icon_selector() {
		catalog.cancel_open()
		set_page("icons")
	}

	function open_location_selector() {
		catalog.cancel_open()
		volumes.sync()
		set_error_message("")
		set_page("locations")
	}

	return { open_icon_selector, open_location_selector }
}

function create_location_selection(volumes: ReturnType<typeof watch_volumes>) {
	function select_location(name: string, target: string, icon_name: string) {
		set_application_label(name)
		set_name(name)
		set_comment(`Open ${name}`)
		set_command(`xdg-open ${quote_exec_argument(target)}`)
		set_icon(icon_name)
		set_target_kind("location")
		set_error_message("")
		set_page("form")
	}

	function select_volume_location(option: volume_option, target: string) {
		select_location(option.name, target, volume_icon_name(option.icon))
	}

	function select_volume(option: volume_option) {
		if (option.target) {
			select_volume_location(option, option.target)
			return
		}
		volumes.mount(option, select_volume_location)
	}

	function select_folder_shortcut() {
		volumes.clear_mount()
		choose_path("Choose a folder or mounted disk", (path) => {
			const mounted = volumes.options
				.peek()
				.find((option) => option.target === path)
			if (mounted) {
				select_volume_location(mounted, path)
				return
			}

			select_location(folder_label(path), path, folder_icon_name(path))
		})
	}

	return { select_volume, select_folder_shortcut }
}

function folder_label(path: string) {
	return base_name(path.replace(/\/+$/, "")) || "Filesystem"
}

function select_image_icon() {
	choose_path(
		"Choose launcher image",
		(path) => {
			set_icon(path)
			set_page("form")
		},
		image_filter,
	)
}

async function create_launcher() {
	if (creating.peek()) return

	const generation = desktop_interaction.generation
	const request = new Gio.Cancellable()
	set_creating(request)
	set_error_message("")

	const monitor = target_monitor.peek()
	const spec = {
		kind: "launcher" as const,
		name: name.peek(),
		comment: comment.peek(),
		command: command.peek(),
		icon: icon.peek(),
		working_directory: working_directory.peek(),
		terminal: terminal.peek(),
	}

	try {
		const directory =
			target_kind.peek() === "location" ||
			(await query_command_directory(spec.command, request))
		if (creating.peek() !== request) return

		if (directory) {
			spec.working_directory = ""
			spec.terminal = false
		}

		const path = await create_desktop_entry(monitor, spec)
		if (creating.peek() !== request) return
		if (!path) {
			set_error_message(
				"Could not create the launcher. Check the selected application and try again.",
			)
			return
		}

		if (generation === desktop_interaction.generation)
			desktop_interaction.select([path])
		hide_creator()
		clear_form()
	} finally {
		if (creating.peek() === request) set_creating(null)
	}
}

function LauncherPages({
	catalog,
	volumes,
	show_application_options,
}: {
	catalog: ReturnType<typeof watch_applications>
	volumes: ReturnType<typeof watch_volumes>
	show_application_options: Accessor<boolean>
}) {
	const navigation = create_selector_navigation(catalog, volumes)
	const location_selection = create_location_selection(volumes)

	return (
		<Gtk.Stack
			transitionType={SLIDE_LEFT_RIGHT}
			vhomogeneous={false}
			vexpand
			$={(self) => onCleanup(bind_stack_page(self, page))}
		>
			<Gtk.StackPage
				name="form"
				child={
					(
						<FormPage
							catalog={catalog}
							show_application_options={show_application_options}
							open_icon_selector={navigation.open_icon_selector}
						/>
					) as Gtk.Widget
				}
			/>
			<Gtk.StackPage
				name="applications"
				child={
					(
						<ApplicationsPage
							catalog={catalog}
							open_location_selector={navigation.open_location_selector}
							select_another_application={select_another_application}
						/>
					) as Gtk.Widget
				}
			/>
			<Gtk.StackPage
				name="locations"
				child={
					(
						<LocationsPage
							volumes={volumes}
							select_volume={location_selection.select_volume}
							select_folder_shortcut={location_selection.select_folder_shortcut}
						/>
					) as Gtk.Widget
				}
			/>
			<Gtk.StackPage
				name="icons"
				child={
					(<IconsPage select_image_icon={select_image_icon} />) as Gtk.Widget
				}
			/>
		</Gtk.Stack>
	)
}

function FormPage({
	catalog,
	show_application_options,
	open_icon_selector,
}: {
	catalog: ReturnType<typeof watch_applications>
	show_application_options: Accessor<boolean>
	open_icon_selector: () => void
}) {
	const selected_application_name = application_label.as(
		(value) => value.trim() || "Choose",
	)
	const working_directory_label = working_directory.as((path) => {
		const directory = path.trim()
		return directory ? folder_label(directory) : "Choose"
	})
	const create_blocked_reason = createComputed(() => {
		if (creating()) return "Creating launcher..."

		const missing_name = !name().trim()
		const missing_command = !command().trim()
		if (missing_name && missing_command)
			return "Enter a launcher name and command."
		if (missing_name) return "Enter a launcher name."
		if (missing_command) return "Enter a command or choose an application."
		return ""
	})
	const can_create = create_blocked_reason.as((reason) => !reason)
	const create_tooltip = create_blocked_reason.as(
		(reason) => reason || "Create the launcher on the desktop",
	)

	return (
		<box orientation={VERTICAL} vexpand>
			<box class="launcher-form" orientation={VERTICAL}>
				<box
					class="launcher-editor"
					orientation={VERTICAL}
					sensitive={creating.as((request) => !request)}
				>
					<LauncherIdentity open_icon_selector={open_icon_selector} />
					{launcher_target_rows(catalog, selected_application_name)}
					{launcher_option_rows(
						show_application_options,
						working_directory_label,
					)}
				</box>

				<ErrorLabel />
			</box>

			<box vexpand />
			<box class="actions" orientation={HORIZONTAL} halign={FILL} hexpand>
				<box hexpand />
				<button label="Cancel" onClicked={hide_creator} />
				<box tooltipText={create_tooltip}>
					<button
						class="suggested-action"
						label="Create Launcher"
						sensitive={can_create}
						onClicked={() => {
							catalog.cancel_open()
							return create_launcher()
						}}
					/>
				</box>
			</box>
		</box>
	)
}

function LauncherIdentity({
	open_icon_selector,
}: {
	open_icon_selector: () => void
}) {
	return (
		<box class="identity-row editor-row" orientation={HORIZONTAL}>
			<Gtk.AspectFrame
				widthRequest={72}
				heightRequest={72}
				ratio={1}
				obeyChild={false}
				hexpand={false}
				vexpand={false}
				halign={CENTER}
				valign={CENTER}
			>
				<button
					class="icon-editor"
					tooltipText={icon.as(icon_tooltip)}
					halign={FILL}
					valign={FILL}
					onClicked={open_icon_selector}
				>
					<ApplicationIcon
						icon={icon.as((value) => value || icons.fallback.app)}
						size={48}
					/>
				</button>
			</Gtk.AspectFrame>
			<box
				class="identity-inputs"
				orientation={VERTICAL}
				valign={CENTER}
				hexpand
			>
				<entry
					text={name}
					placeholderText="New Launcher"
					onNotifyText={(self) => set_name(self.text)}
				/>
				<entry
					text={comment}
					placeholderText="Add a description"
					onNotifyText={(self) => set_comment(self.text)}
				/>
			</box>
		</box>
	)
}

function launcher_target_rows(
	catalog: ReturnType<typeof watch_applications>,
	selected_application_name: Accessor<string>,
) {
	return [
		<Gtk.Separator />,
		<box class="application-row editor-row" orientation={HORIZONTAL}>
			<label label="Target" xalign={0} hexpand />
			<button class="application-picker" onClicked={catalog.open}>
				<box orientation={HORIZONTAL}>
					<label
						label={selected_application_name}
						ellipsize={EllipsizeMode.END}
					/>
					<image iconName={icons.ui.next} />
				</box>
			</button>
		</box>,

		<Gtk.Separator />,
		<box class="command-row editor-row" orientation={HORIZONTAL}>
			<label label="Command" xalign={0} />
			<entry
				text={command}
				placeholderText="application --option"
				hexpand
				onNotifyText={(self) => {
					const manually_edited = self.text !== command.peek()
					set_command(self.text)
					if (manually_edited) set_target_kind("custom")
				}}
			/>
		</box>,
	]
}

function launcher_option_rows(
	show_application_options: Accessor<boolean>,
	working_directory_label: Accessor<string>,
) {
	return [
		<Gtk.Separator visible={show_application_options} />,
		<box
			class="working-folder-row editor-row"
			orientation={HORIZONTAL}
			visible={show_application_options}
		>
			<label label="Working Directory" xalign={0} hexpand />
			<box class="folder-control" orientation={HORIZONTAL}>
				<button
					class="folder-picker"
					tooltipText={working_directory}
					onClicked={() =>
						choose_path("Choose working directory", set_working_directory)
					}
				>
					<box orientation={HORIZONTAL}>
						<image iconName={icons.ui.folder} />
						<label
							label={working_directory_label}
							ellipsize={EllipsizeMode.END}
						/>
					</box>
				</button>
				<button
					class="clear-folder"
					tooltipText="Use application default"
					visible={working_directory.as(Boolean)}
					onClicked={() => set_working_directory("")}
				>
					<image iconName={icons.ui.clear} />
				</button>
			</box>
		</box>,

		<Gtk.Separator visible={show_application_options} />,
		<box
			class="terminal-row editor-row"
			orientation={HORIZONTAL}
			visible={show_application_options}
		>
			<label label="Run in Terminal" xalign={0} hexpand />
			<switch
				active={terminal}
				valign={CENTER}
				onNotifyActive={(self) => set_terminal(self.active)}
			/>
		</box>,
	]
}

function ApplicationsPage({
	catalog,
	open_location_selector,
	select_another_application,
}: {
	catalog: ReturnType<typeof watch_applications>
	open_location_selector: () => void
	select_another_application: () => void
}) {
	const show_application_empty = catalog.has_results.as(
		(has_options) => !has_options,
	)

	return (
		<box class="selector-page" orientation={VERTICAL}>
			<box class="selector-content" orientation={VERTICAL} vexpand>
				<entry
					class="selector-search"
					placeholderText="Search installed applications"
					primaryIconName={icons.ui.search}
					text={application_search}
					onNotifyText={(self) => catalog.search(self.text)}
				/>
				<box class="selector-results-surface" orientation={VERTICAL} vexpand>
					<Gtk.ScrolledWindow
						visible={catalog.has_results}
						vexpand
						hscrollbarPolicy={Gtk.PolicyType.NEVER}
					>
						<Gtk.GridView
							class="application-list"
							model={catalog.selection}
							factory={catalog.factory}
							minColumns={1}
							maxColumns={1}
							$={catalog.attach}
						/>
					</Gtk.ScrolledWindow>
					<Placeholder
						icon_name={icons.ui.search}
						label="No results found"
						visible={show_application_empty}
					/>
				</box>
			</box>
			<box class="selector-actions" orientation={HORIZONTAL} hexpand>
				<box hexpand />
				<SelectorAction
					icon={icons.fallback.drive}
					label="Choose Folder or Disk"
					on_clicked={open_location_selector}
				/>
				<SelectorAction
					icon={icons.ui.open}
					label="Choose Another Application"
					on_clicked={select_another_application}
				/>
			</box>
		</box>
	)
}

function LocationsPage({
	volumes,
	select_volume,
	select_folder_shortcut,
}: {
	volumes: ReturnType<typeof watch_volumes>
	select_volume: (option: volume_option) => void
	select_folder_shortcut: () => void
}) {
	const has_volume_options = volumes.options.as((options) => options.length > 0)

	return (
		<box class="selector-page" orientation={VERTICAL}>
			<box class="selector-content" orientation={VERTICAL} vexpand>
				<box class="selector-results-surface" orientation={VERTICAL} vexpand>
					<Gtk.ScrolledWindow
						visible={has_volume_options}
						vexpand
						hscrollbarPolicy={Gtk.PolicyType.NEVER}
					>
						<box class="location-list" orientation={VERTICAL}>
							<For each={volumes.options}>
								{(option) => (
									<button
										class="location-option"
										sensitive={volumes.mounting.as((request) => !request)}
										onClicked={() => select_volume(option)}
									>
										<box orientation={HORIZONTAL}>
											<image gicon={option.icon} pixelSize={32} />
											<box
												class="option-copy"
												orientation={VERTICAL}
												valign={CENTER}
												hexpand
											>
												<label
													class="option-title"
													label={option.name}
													xalign={0}
													ellipsize={EllipsizeMode.END}
												/>
												<label
													class="option-detail"
													label={volumes.mounting.as((request) =>
														request?.key === option.key
															? "Mounting..."
															: option.detail,
													)}
													xalign={0}
													ellipsize={EllipsizeMode.END}
												/>
											</box>
											<image iconName={icons.ui.next} />
										</box>
									</button>
								)}
							</For>
						</box>
					</Gtk.ScrolledWindow>
					<Placeholder
						icon_name={icons.fallback.drive}
						label="No disks or volumes found"
						visible={has_volume_options.as((has_options) => !has_options)}
					/>
				</box>
				<ErrorLabel />
			</box>
			<box class="selector-actions" orientation={HORIZONTAL} hexpand>
				<box hexpand />
				<SelectorAction
					icon={icons.ui.folder_open}
					label="Choose a Folder"
					on_clicked={select_folder_shortcut}
				/>
			</box>
		</box>
	)
}

function IconsPage({ select_image_icon }: { select_image_icon: () => void }) {
	const icon_picker_active = page.as((current) => current === "icons")

	return (
		<box class="selector-page" orientation={VERTICAL}>
			<IconPicker
				active={icon_picker_active}
				on_pick={(name) => {
					set_icon(name)
					set_page("form")
				}}
			/>
			<box class="selector-actions" orientation={HORIZONTAL} hexpand>
				<box hexpand />
				<SelectorAction
					icon={icons.fallback.image}
					label="Choose an Image"
					on_clicked={select_image_icon}
				/>
			</box>
		</box>
	)
}

const [target_monitor, set_target_monitor] = createState("")

const [name, set_name] = createState("")
const [comment, set_comment] = createState("")
const [command, set_command] = createState("")
const [icon, set_icon] = createState("")
const [application_label, set_application_label] = createState("")
const [working_directory, set_working_directory] = createState("")
const [terminal, set_terminal] = createState(false)
const [target_kind, set_target_kind] = createState<creator_target>("custom")
const [error_message, set_error_message] = createState("")
const [page, set_page] = createState<creator_page>("form")
const [application_search, set_application_search] = createState("")
const [creating, set_creating] = createState<Gio.Cancellable | null>(null)

let creator_sequence = 0

function cancel_pending() {
	creator_sequence++
	creating.peek()?.cancel()
	set_creating(null)
}

function file_filter(name: string, mime_types: string[]) {
	const filter = new Gtk.FileFilter({ name })
	for (const mime_type of mime_types) filter.add_mime_type(mime_type)
	return filter
}

const image_filter = file_filter("Images", ["image/*"])

const application_filter = file_filter("Applications", [
	"application/x-executable",
	"application/x-elf",
	"application/vnd.appimage",
	"application/x-shellscript",
	"text/x-shellscript",
])

function creator_window() {
	return app.get_window(window_name)
}

function hide_creator() {
	creator_window()?.hide()
}

function to_volume_option(volume: Gio.Volume): volume_option {
	const root = volume.get_mount()?.get_root()
	const target = root?.get_path() ?? root?.get_uri() ?? ""
	const can_mount = volume.can_mount()
	return {
		key:
			volume.get_uuid() ??
			volume.get_identifier(Gio.VOLUME_IDENTIFIER_KIND_UNIX_DEVICE) ??
			volume.get_name(),
		volume,
		name: volume.get_name(),
		detail: target || (can_mount ? "Not mounted" : "Unavailable"),
		icon: volume.get_symbolic_icon(),
		target,
		can_mount,
	}
}

function watch_applications(
	on_select: (application: AstalApps.Application) => void,
) {
	const all_applications = createBinding(applications, "list")
	const application_model = Gio.ListStore.new(AstalApps.Application.$gtype)
	let application_query = ""
	const search_index = new WeakMap<AstalApps.Application, string>()

	const sorter = Gtk.CustomSorter.new((left, right) =>
		compare_applications(
			left as unknown as AstalApps.Application,
			right as unknown as AstalApps.Application,
		),
	)
	const sorted = Gtk.SortListModel.new(application_model, sorter)
	sorted.set_incremental(true)

	function indexed_search_text(application: AstalApps.Application) {
		const cached = search_index.get(application)
		if (cached !== undefined) return cached

		const text = search_text(application)
		search_index.set(application, text)
		return text
	}

	const filter = Gtk.CustomFilter.new((item) => {
		if (!(item instanceof AstalApps.Application)) return false
		return indexed_search_text(item).includes(application_query)
	})
	const filtered = Gtk.FilterListModel.new(sorted, filter)
	filtered.set_incremental(false)
	const selection = Gtk.NoSelection.new(filtered)
	const factory = create_application_factory(selection, on_select)
	let grid: Gtk.GridView | null = null

	function sync() {
		application_model.splice(
			0,
			application_model.get_n_items(),
			all_applications.peek(),
		)
	}

	sync()
	onCleanup(all_applications.subscribe(sync))

	function reset_anchor() {
		if (selection.get_n_items() > 0)
			grid?.scroll_to(0, Gtk.ListScrollFlags.NONE, null)
	}

	function search(value: string) {
		set_application_search(value)
		const next_query = normalize_query(value)
		if (next_query === application_query) {
			reset_anchor()
			return
		}

		application_query = next_query
		filter.changed(Gtk.FilterChange.DIFFERENT)
		reset_anchor()
	}

	const opening = watch_application_opening(sorted, reset_anchor, search)

	return {
		selection,
		factory,
		has_results: createBinding(filtered, "nItems").as(Boolean),
		attach: (widget: Gtk.GridView) => {
			grid = widget
		},
		search,
		open: opening.open,
		cancel_open: opening.cancel,
	}
}

function watch_application_opening(
	sorted: Gtk.SortListModel,
	reset_anchor: () => void,
	search: (value: string) => void,
) {
	let open_pending = false

	function finish_opening() {
		if (!open_pending) return

		idle(() => {
			if (!open_pending || sorted.get_pending() > 0) return

			reset_anchor()
			open_pending = false
			set_page("applications")
		})
	}

	const handler = sorted.connect("notify::pending", finish_opening)
	onCleanup(() => sorted.disconnect(handler))

	return {
		open: () => {
			open_pending = true
			search("")
			finish_opening()
		},
		cancel: () => {
			open_pending = false
		},
	}
}

function watch_volumes() {
	const volume_monitor = Gio.VolumeMonitor.get()
	const [volume_options, set_volume_options] = createState<volume_option[]>([])
	const [mounting_volume, set_mounting_volume] = createState<{
		key: string
	} | null>(null)

	function sync_volumes() {
		set_volume_options(
			volume_monitor
				.get_volumes()
				.map(to_volume_option)
				.filter((option) => option.target || option.can_mount)
				.sort((left, right) => left.name.localeCompare(right.name)),
		)
	}

	const changed = () => {
		if (page.peek() === "locations" && creator_window()?.get_visible())
			sync_volumes()
	}
	const handlers = volume_signals.map((signal) =>
		volume_monitor.connect(signal, changed),
	)

	onCleanup(() => {
		for (const handler of handlers) volume_monitor.disconnect(handler)
	})
	onCleanup(
		page.subscribe(() => {
			if (page.peek() !== "locations") set_mounting_volume(null)
		}),
	)

	const mount = create_volume_mount(
		mounting_volume,
		set_mounting_volume,
		sync_volumes,
	)

	return {
		options: volume_options,
		sync: sync_volumes,
		mounting: mounting_volume,
		mount,
		clear_mount: () => set_mounting_volume(null),
	}
}

function create_volume_mount(
	mounting_volume: Accessor<{ key: string } | null>,
	set_mounting_volume: (request: { key: string } | null) => void,
	sync_volumes: () => void,
) {
	function finish_mount(
		option: volume_option,
		request: { key: string },
		response: Gio.AsyncResult,
		on_mounted: (option: volume_option, target: string) => void,
	) {
		const mounted = mounted_location(option.volume, response)
		if (request !== mounting_volume.peek()) return

		if (mounted.ok) on_mounted(option, mounted.value)
		else set_error_message(mount_failure(option, mounted.err))
		set_mounting_volume(null)
		sync_volumes()
	}

	function mount(
		option: volume_option,
		on_mounted: (option: volume_option, target: string) => void,
	) {
		if (!option.can_mount || mounting_volume.peek()) return

		const request = { key: option.key }
		set_mounting_volume(request)
		set_error_message("")

		const parent = creator_window()
		if (!parent) {
			set_mounting_volume(null)
			set_error_message("Launcher window is no longer available")
			return
		}

		const started = attempt(() =>
			option.volume.mount(
				Gio.MountMountFlags.NONE,
				Gtk.MountOperation.new(parent),
				null,
				(_volume, response) =>
					finish_mount(option, request, response, on_mounted),
			),
		)
		if (started.ok) return

		set_mounting_volume(null)
		set_error_message(mount_failure(option, started.err))
	}

	return mount
}

function watch_command_directory() {
	const [command_directory, set_command_directory] = createState(false)
	let command_query: Gio.Cancellable | null = null

	const check_command = debounce(command_check_delay_ms, () => {
		command_query?.cancel()
		const cancellable = new Gio.Cancellable()
		command_query = cancellable
		void query_command_directory(command.peek(), cancellable).then(
			(directory) => {
				if (command_query !== cancellable) return

				command_query = null
				set_command_directory(directory)
			},
		)
	})

	check_command.call()
	const unsubscribe_command = command.subscribe(() => check_command.call())
	onCleanup(() => {
		unsubscribe_command()
		check_command.cancel()
		command_query?.cancel()
		command_query = null
	})
	return command_directory
}

function gtk_ordering(difference: number) {
	if (difference < 0) return Gtk.Ordering.SMALLER
	if (difference > 0) return Gtk.Ordering.LARGER
	return Gtk.Ordering.EQUAL
}

function compare_applications(
	left: AstalApps.Application,
	right: AstalApps.Application,
) {
	const by_frequency = right.get_frequency() - left.get_frequency()
	if (by_frequency !== 0) return gtk_ordering(by_frequency)
	return gtk_ordering(left.get_name().localeCompare(right.get_name()))
}

function search_text(application: AstalApps.Application) {
	return [
		application.get_name(),
		application.get_description(),
		application.get_executable(),
	]
		.filter(Boolean)
		.join("\n")
		.toLowerCase()
}

function create_application_cell(
	on_select: (application: AstalApps.Application) => void,
) {
	return createRoot((dispose) => {
		const [cell_icon, set_cell_icon] = createState(icons.fallback.app)
		let current_application: AstalApps.Application | null = null
		let title!: Gtk.Label
		let detail!: Gtk.Label

		const widget = (
			<button
				class="application-option"
				halign={FILL}
				hexpand
				onClicked={() => {
					if (current_application) on_select(current_application)
				}}
			>
				<box orientation={HORIZONTAL}>
					<ApplicationIcon icon={cell_icon} size={40} />
					<box
						class="option-copy"
						orientation={VERTICAL}
						valign={CENTER}
						hexpand
					>
						<label
							class="option-title"
							xalign={0}
							ellipsize={EllipsizeMode.END}
							$={(self) => {
								title = self
							}}
						/>
						<label
							class="option-detail"
							xalign={0}
							ellipsize={EllipsizeMode.END}
							$={(self) => {
								detail = self
							}}
						/>
					</box>
				</box>
			</button>
		) as Gtk.Button
		return {
			widget,
			bind(
				application: AstalApps.Application,
				position: number,
				count: number,
			) {
				current_application = application
				widget.remove_css_class("first")
				widget.remove_css_class("last")
				if (position === 0) widget.add_css_class("first")
				if (position === count - 1) widget.add_css_class("last")

				set_cell_icon(application.get_icon_name() || icons.fallback.app)
				title.set_label(application.get_name())
				detail.set_label(
					application.get_description() || application.get_executable(),
				)
			},
			clear() {
				current_application = null
			},
			dispose,
		}
	})
}

function create_application_factory(
	selection: Gtk.NoSelection,
	on_select: (application: AstalApps.Application) => void,
) {
	const factory = Gtk.SignalListItemFactory.new()
	const cells = new WeakMap<
		Gtk.ListItem,
		ReturnType<typeof create_application_cell>
	>()

	factory.connect("setup", (_factory, object) => {
		const item = object as Gtk.ListItem
		const cell = create_application_cell(on_select)
		item.set_activatable(false)
		item.set_selectable(false)
		item.set_child(cell.widget)
		cells.set(item, cell)
	})

	factory.connect("bind", (_factory, object) => {
		const item = object as Gtk.ListItem
		const application = item.get_item()
		const cell = cells.get(item)
		if (!(application instanceof AstalApps.Application) || !cell) return

		cell.bind(application, item.get_position(), selection.get_n_items())
	})

	factory.connect("unbind", (_factory, object) => {
		const item = object as Gtk.ListItem
		cells.get(item)?.clear()
	})

	factory.connect("teardown", (_factory, object) => {
		const item = object as Gtk.ListItem
		const cell = cells.get(item)
		if (!cell) return

		cell.dispose()
		item.set_child(null)
		cells.delete(item)
	})
	return factory
}

function ErrorLabel() {
	return (
		<label
			class="error"
			label={error_message}
			visible={error_message.as(Boolean)}
			xalign={0}
			wrap
		/>
	)
}

function SelectorAction({
	icon,
	label,
	on_clicked,
}: {
	icon: string
	label: string
	on_clicked: () => void
}) {
	return (
		<button onClicked={on_clicked}>
			<box orientation={HORIZONTAL}>
				<image iconName={icon} />
				<label label={label} />
			</box>
		</button>
	)
}

function clear_form() {
	set_name("")
	set_comment("")
	set_command("")
	set_icon("")
	set_application_label("")
	set_working_directory("")
	set_terminal(false)
	set_target_kind("custom")

	set_error_message("")
	set_page("form")
	set_application_search("")
}

function quote_exec_argument(value: string) {
	return `"${value
		.replace(/%/g, "%%")
		.replace(/[`"$\\]/g, (character) => `\\${character}`)}"`
}

function volume_icon_name(icon: Gio.Icon) {
	if (icon instanceof Gio.ThemedIcon)
		return icon.get_names()[0] || icons.fallback.drive
	return icon.to_string() || icons.fallback.drive
}

function mount_failure(option: volume_option, reason: unknown) {
	return `Could not mount ${option.name}. ${reason}`
}

function mounted_location(
	volume: Gio.Volume,
	response: Gio.AsyncResult,
): result<string> {
	const mounted = confirmed(
		attempt(() => volume.mount_finish(response)),
		"Mount returned false",
	)
	if (!mounted.ok) return mounted

	const root = volume.get_mount()?.get_root()
	const target = root?.get_path() ?? root?.get_uri()
	if (!target) return err("Mounted volume has no accessible location")
	return ok(target)
}

function folder_icon_name(path: string) {
	const folders: [string | null, string][] = special_folder_icons.map(
		([directory, icon]) => [GLib.get_user_special_dir(directory), icon],
	)
	folders.push([GLib.get_home_dir(), "folder-home"])

	const selected = Gio.File.new_for_path(path)
	const match = folders.find(
		([folder]) => folder && selected.equal(Gio.File.new_for_path(folder)),
	)
	return match?.[1] ?? "folder"
}

function choose_path(
	title: string,
	on_select: (path: string) => void,
	filter?: Gtk.FileFilter,
) {
	const pick_folder = !filter
	const sequence = creator_sequence
	const dialog = new Gtk.FileDialog({ title, modal: true })
	const parent = creator_window()
	if (!parent) return

	if (filter) {
		const filters = Gio.ListStore.new(Gtk.FileFilter.$gtype)
		filters.append(filter)
		dialog.set_filters(filters)
		dialog.set_default_filter(filter)
	}

	const finish = (_source: unknown, response: Gio.AsyncResult) => {
		const chosen = attempt(() => {
			const file = pick_folder
				? dialog.select_folder_finish(response)
				: dialog.open_finish(response)
			return file?.get_path()
		})
		if (sequence !== creator_sequence) return
		if (!chosen.ok && is_dialog_dismissed(chosen.err)) return
		if (!chosen.ok) {
			log_error(chosen, `desktop.launcher_chooser: ${title} failed`)
			return
		}
		if (!chosen.value) {
			console.error(`desktop.launcher_chooser: ${title} has no local path`)
			return
		}

		on_select(chosen.value)
	}

	if (pick_folder) dialog.select_folder(parent, null, finish)
	else dialog.open(parent, null, finish)
}

function command_target_file(value: string): Gio.File | null {
	const parsed = attempt(() => GLib.shell_parse_argv(value.trim()))
	if (!parsed.ok) return null

	const [valid, argv] = parsed.value
	if (!valid || argv?.length !== 2 || argv[0] !== "xdg-open") return null

	const target = argv[1]
	if (target.startsWith("file://")) return Gio.File.new_for_uri(target)
	if (GLib.path_is_absolute(target)) return Gio.File.new_for_path(target)
	return null
}

function query_command_directory(
	value: string,
	cancellable: Gio.Cancellable | null,
): Promise<boolean> {
	const file = command_target_file(value)
	if (!file) return Promise.resolve(false)
	return new Promise((resolve) => {
		file.query_info_async(
			"standard::type",
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_DEFAULT,
			cancellable,
			(_source, response) => {
				const info = attempt(() => file.query_info_finish(response))
				resolve(
					info.ok && info.value.get_file_type() === Gio.FileType.DIRECTORY,
				)
			},
		)
	})
}
