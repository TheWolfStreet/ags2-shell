import app from "$lib/app"

import { createComputed, createRoot, createState, onCleanup } from "ags"
import { Gtk } from "ags/gtk4"

import icons from "$lib/icons"
import { hyprland } from "$lib/hyprland"
import { bind_stack_page } from "$lib/gtk"
import {
	focus_client,
	move_client_to_workspace,
	raise_client,
} from "$lib/windowing"
import { collect_options, is_changed } from "$lib/option_schema"

import options, { scaled } from "$shell/options"

import { create_pages } from "./components/pages"

export namespace Settings {
	const window_name = "settings-dialog"
	const { SLIDE_LEFT_RIGHT } = Gtk.StackTransitionType
	const { CENTER } = Gtk.Align
	const { HORIZONTAL, VERTICAL } = Gtk.Orientation

	function settings_client() {
		const app_id = app.get_application_id()
		return hyprland.clients.find(
			(client) => client.class === app_id && client.title === "Settings",
		)
	}

	async function bring_forward() {
		const client = settings_client()
		if (!client) return

		const workspace = hyprland.focusedWorkspace?.id
		if (workspace != null && client.workspace?.id !== workspace)
			await move_client_to_workspace(client, workspace)
		await focus_client(client)
		await raise_client(client)
	}

	function open_settings() {
		const settings = settings_window()
		app.get_window("quicksettings")?.hide()
		if (settings.visible) void bring_forward()
		else settings.show()
	}

	export function Button() {
		return (
			<button valign={CENTER} onClicked={open_settings}>
				<image iconName={icons.ui.settings} useFallback />
			</button>
		)
	}

	function Window() {
		const pages = create_pages()
		if (!pages.length) throw new Error("Settings has no pages")

		const all_opts = collect_options(options)

		const [current_page, set_current_page] = createState(pages[0].name)

		const any_changed = createComputed(() => all_opts.some(is_changed))

		function reset_all() {
			all_opts.forEach((opt) => opt.reset())
		}
		return (
			<Gtk.Window
				title="Settings"
				name={window_name}
				class="settings-dialog"
				application={app}
				defaultHeight={scaled(600)}
				defaultWidth={scaled(500)}
				hideOnClose
				iconName={icons.ui.settings}
			>
				<box orientation={VERTICAL}>
					<centerbox class="header">
						<button
							class="reset"
							$type="start"
							valign={CENTER}
							sensitive={any_changed}
							tooltipText="Reset"
							onClicked={reset_all}
						>
							<image iconName={icons.ui.refresh} useFallback />
						</button>

						<box class="pager horizontal" $type="center">
							{pages.map(({ name, icon_name }) => (
								<button
									class={current_page.as((value) =>
										value === name ? `active` : "",
									)}
									valign={CENTER}
									onClicked={() => set_current_page(name)}
								>
									<box>
										<image iconName={icon_name} useFallback />
										<label label={name} />
									</box>
								</button>
							))}
						</box>

						<button
							class="close"
							$type="end"
							valign={CENTER}
							onClicked={() => app.get_window(window_name)?.close()}
						>
							<image iconName={icons.ui.close} useFallback />
						</button>
					</centerbox>

					<stack
						transitionType={SLIDE_LEFT_RIGHT}
						$={(self) => onCleanup(bind_stack_page(self, current_page))}
					>
						{pages.map(({ name, icon_name, widget }) => (
							<Gtk.StackPage name={name} iconName={icon_name} child={widget} />
						))}
					</stack>
				</box>
			</Gtk.Window>
		)
	}

	function settings_window() {
		return (
			app.get_window(window_name) ?? createRoot(() => Window() as Gtk.Window)
		)
	}

	export function preload() {
		const window = settings_window()
		const [, width] = window.measure(HORIZONTAL, -1)
		window.measure(VERTICAL, width)
	}
}
