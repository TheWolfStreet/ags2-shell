import app from "$lib/app"

import { Gtk } from "ags/gtk4"
import {
	type Accessor,
	type Node,
	With,
	createBinding,
	createComputed,
	createState,
	onCleanup,
} from "ags"

import AstalPowerProfiles from "gi://AstalPowerProfiles"
import Gio from "gi://Gio"

import icons from "$lib/icons"
import { attempt, log_error, log_error_async, unwrap_or } from "$lib/result"
import { launch_program } from "$lib/app_launch"
import { notify_missing_programs } from "$lib/notification_daemon"
import { has_program } from "$lib/subprocess"
import { on_window_toggle } from "$lib/windowing"

import { asusctl } from "$service/asusctl"
import { sleep_inhibitor } from "$service/sleep_inhibitor"

import {
	ToggleButton,
	Menu,
	SettingsRow,
} from "widget/Bar/components/QuickSettings/components/SubmenuControls"
import { Placeholder } from "widget/shared/Placeholder"

const { VERTICAL } = Gtk.Orientation

export namespace PowerProfiles {
	const menu_name = "profile-selector"
	const missing_name = "missing-profile"

	type profile_provider = {
		active: Accessor<string>
		select: (profile: string) => void
		profiles: () => string[]
		icon: (p: string) => string
		label: (p: string) => string
		extra_settings?: () => Node
		toggle_profiles: () => { on: string; off: string }
	}

	function mapped_icon(map: Record<string, string>, key: string) {
		return map[key] || icons.missing
	}

	function prettify(name: string) {
		return name
			.split("-")
			.map((word) => `${word.at(0)?.toUpperCase()}${word.slice(1)}`)
			.join(" ")
	}

	function preferred(available: string[], wanted: string, fallback: string) {
		return available.includes(wanted) ? wanted : fallback
	}

	function power_toggle_profiles(available: string[]) {
		const off = preferred(available, "balanced", available[0] ?? "balanced")
		const other = available.find((profile) => profile !== off) ?? off
		return { on: preferred(available, "power-saver", other), off }
	}

	const asus_provider: profile_provider = {
		active: createBinding(asusctl, "profile"),
		select: (profile) =>
			log_error_async(asusctl.set_profile(profile), "power_profiles.select:"),
		profiles: () => asusctl.profiles,
		icon: (profile) => mapped_icon(icons.asusctl.profile, profile),
		label: (profile) => profile,
		extra_settings: () => (
			<SettingsRow
				on_clicked={() => {
					if (notify_missing_programs("rog-control-center"))
						log_error_async(
							launch_program(["rog-control-center"]),
							"power_profiles: Could not open settings",
						)
				}}
			/>
		),
		toggle_profiles: () => ({ on: "Quiet", off: "Balanced" }),
	}

	function daemon_provider(
		power_profiles: AstalPowerProfiles.PowerProfiles,
	): profile_provider {
		function profiles() {
			return unwrap_or(
				attempt(() =>
					power_profiles.get_profiles().map((item) => item.profile),
				),
				[],
				"power_profiles.profiles:",
			)
		}
		return {
			active: createBinding(power_profiles, "activeProfile"),
			profiles,
			select: (profile) => {
				log_error(
					attempt(() => power_profiles.set_active_profile(profile)),
					"power_profiles.select:",
				)
			},
			icon: (p) => mapped_icon(icons.powerprofile, p),
			label: prettify,
			toggle_profiles: () => power_toggle_profiles(profiles()),
		}
	}

	const asus_available = createBinding(asusctl, "available")
	const [power_profile_service, set_power_profile_service] =
		createState<AstalPowerProfiles.PowerProfiles | null>(null)
	const [power_revision, set_power_revision] = createState(0)
	let version_handler = 0

	function bump_power_revision() {
		set_power_revision((revision) => revision + 1)
	}

	function attach_power_profiles() {
		const created = attempt(() => new AstalPowerProfiles.PowerProfiles())
		if (!log_error(created, "power_profiles.connect:")) return

		const current = created.value
		const version = attempt(() => current.get_version())
		if (!log_error(version, "power_profiles.version:")) return

		version_handler = current.connect("notify::version", bump_power_revision)
		set_power_profile_service(current)
	}

	function detach_power_profiles() {
		const current = power_profile_service.peek()
		if (current) current.disconnect(version_handler)
		version_handler = 0
		set_power_profile_service(null)
	}

	const watch = Gio.bus_watch_name(
		Gio.BusType.SYSTEM,
		"org.freedesktop.UPower.PowerProfiles",
		Gio.BusNameWatcherFlags.NONE,
		attach_power_profiles,
		detach_power_profiles,
	)
	app.connect("shutdown", () => Gio.bus_unwatch_name(watch))

	function daemon_provider_or_none(): profile_provider | undefined {
		const created = attempt(() => {
			const power_profiles = power_profile_service.peek()
			if (!power_profiles) return undefined
			if (!power_profiles.get_version()) return undefined
			return daemon_provider(power_profiles)
		})
		return unwrap_or(created, undefined, "power_profiles.provider:")
	}

	const provider = createComputed(() => {
		if (asus_available()) return asus_provider

		power_profile_service()
		power_revision()
		return daemon_provider_or_none()
	})

	function ProviderToggle({ provider }: { provider: profile_provider }) {
		const active = provider.active
		const { on, off } = provider.toggle_profiles()
		return (
			<ToggleButton
				name={menu_name}
				icon_name={active.as((profile) => provider.icon(profile))}
				label={active.as((profile) => provider.label(profile))}
				on_toggle={
					on === off
						? undefined
						: () => provider.select(active.peek() === off ? on : off)
				}
				active={active.as((profile) => profile !== off)}
			/>
		)
	}

	function SleepInhibitToggle() {
		const { inhibited } = sleep_inhibitor
		return (
			<centerbox hexpand>
				<button
					$type="end"
					class={inhibited.as((on) => (on ? "active" : ""))}
					tooltipText={inhibited.as((on) =>
						on ? "Sleep inhibited" : "Inhibit sleep",
					)}
					onClicked={sleep_inhibitor.toggle}
				>
					<image
						iconName={inhibited.as((on) =>
							on ? icons.sleep_inhibit.on : icons.sleep_inhibit.off,
						)}
						useFallback
					/>
				</button>
			</centerbox>
		)
	}

	function ProviderSelector({ provider }: { provider: profile_provider }) {
		const active = provider.active
		const profiles = provider.profiles()
		return (
			<Menu
				name={menu_name}
				icon_name={active.as((profile) => provider.icon(profile))}
				title="Profiles"
				header_child={<SleepInhibitToggle />}
			>
				<box orientation={VERTICAL} hexpand>
					{profiles.map((p) => (
						<button onClicked={() => provider.select(p)}>
							<box class="profile-item horizontal">
								<image iconName={provider.icon(p)} />
								<label label={provider.label(p)} />
							</box>
						</button>
					))}
					{provider.extra_settings && (
						<box orientation={VERTICAL}>
							<Gtk.Separator />
							{provider.extra_settings()}
						</box>
					)}
				</box>
			</Menu>
		)
	}

	function MissingToggle() {
		return (
			<ToggleButton
				name={missing_name}
				icon_name={icons.missing}
				label="No Provider"
			/>
		)
	}

	function MissingSelector() {
		return (
			<Menu
				name={missing_name}
				icon_name={icons.missing}
				title="Install asusctl or powerprofiles daemon"
			>
				<Placeholder
					icon_name={icons.missing}
					label="No power profile provider found"
				/>
			</Menu>
		)
	}

	export namespace State {
		export function Power() {
			return (
				<With value={provider}>
					{(current) => {
						if (!current) return <box visible={false} />

						const active = current.active
						const { off } = current.toggle_profiles()
						const icon = active.as((profile) => current.icon(profile))
						const visible = active.as((profile) => profile !== off)
						return <image iconName={icon} visible={visible} useFallback />
					}}
				</With>
			)
		}

		export function Asus() {
			const mode = createBinding(asusctl, "mode")
			const mode_icon = mode.as((value) =>
				mapped_icon(icons.asusctl.mode, value),
			)
			return (
				<image
					iconName={mode_icon}
					visible={createComputed(
						() => asus_available() && mode() !== "Hybrid",
					)}
					useFallback
				/>
			)
		}
	}

	export function Toggle() {
		return (
			<With value={provider}>
				{(current) =>
					current ? <ProviderToggle provider={current} /> : <MissingToggle />
				}
			</With>
		)
	}

	export function Selector() {
		onCleanup(
			on_window_toggle("quicksettings", (visible) => {
				if (visible && has_program("asusctl"))
					log_error_async(asusctl.refresh(), "power_profiles.refresh:")
			}),
		)
		return (
			<With value={provider}>
				{(current) =>
					current ? (
						<ProviderSelector provider={current} />
					) : (
						<MissingSelector />
					)
				}
			</With>
		)
	}
}
