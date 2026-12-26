import { createBinding, createComputed, onCleanup } from "ags"
import { Gtk } from "ags/gtk4"

import AstalBattery from "gi://AstalBattery"

import {
	seconds_per_day,
	seconds_per_hour,
	seconds_per_minute,
} from "$lib/time"

import { scaled } from "$shell/options"

import { create_animated_popover } from "widget/shared/animated_popover"

import { PanelButton } from "../PanelButton"

const battery = AstalBattery.get_default()

const percentage = createBinding(battery, "percentage")
const is_present = createBinding(battery, "isPresent")
const icon_name = createBinding(battery, "batteryIconName")

function format_duration(seconds: number) {
	const total_seconds = Math.max(0, Math.floor(seconds))
	if (total_seconds === 0) return ""
	if (total_seconds < seconds_per_minute) return `${total_seconds} sec`

	const days = Math.floor(total_seconds / seconds_per_day)
	const hours = Math.floor((total_seconds % seconds_per_day) / seconds_per_hour)
	const minutes = Math.floor(
		(total_seconds % seconds_per_hour) / seconds_per_minute,
	)
	const parts: string[] = []

	if (days > 0) parts.push(`${days} day${days === 1 ? "" : "s"}`)
	if (hours > 0) parts.push(`${hours} hr`)
	if (minutes > 0) parts.push(`${minutes} min`)
	return parts.join(" ")
}

export function Battery() {
	const state = createBinding(battery, "state")
	const time_to_empty = createBinding(battery, "timeToEmpty")
	const time_to_full = createBinding(battery, "timeToFull")

	const remaining_time = createComputed(() => {
		const { State } = AstalBattery
		const current = state()
		if (current === State.FULLY_CHARGED) return "Fully charged"
		if (current === State.EMPTY) return "Empty"
		if (current === State.PENDING_CHARGE) return "Pending charge"
		if (current === State.PENDING_DISCHARGE) return "Pending discharge"
		if (current !== State.CHARGING && current !== State.DISCHARGING)
			return "Unknown"

		const is_charging = current === State.CHARGING
		const formatted = format_duration(
			is_charging ? time_to_full() : time_to_empty(),
		)
		if (!formatted) return is_charging ? "Charging" : "Draining"
		return is_charging ? `${formatted} until full` : `${formatted} remaining`
	})

	const { popover, revealer, dispose } = create_animated_popover({
		menu: false,
	})
	revealer.set_child(
		(
			<box class="batterystate vertical" orientation={Gtk.Orientation.VERTICAL}>
				<Gtk.ProgressBar
					class="percentage"
					fraction={percentage}
					widthRequest={scaled(125)}
				/>
				<label label={remaining_time} />
			</box>
		) as Gtk.Widget,
	)

	onCleanup(dispose)
	return (
		<PanelButton
			visible={is_present}
			onClicked={() => popover.popup()}
			$={(self) => popover.set_parent(self)}
		>
			<box class="battery horizontal">
				<image iconName={icon_name} useFallback />
				<label
					label={percentage.as(
						(value) => `${Math.floor((value + Number.EPSILON) * 100)}%`,
					)}
				/>
			</box>
		</PanelButton>
	)
}
