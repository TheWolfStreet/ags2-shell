import "$lib/app"

import type { Accessor } from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import env from "$lib/env"
import icons from "$lib/icons"
import { choice, create_options, font, icon, range } from "$lib/option_schema"

const popup_positions = [
	"top-left",
	"top-center",
	"top-right",
	"bottom-left",
	"bottom-center",
	"bottom-right",
] as const
const panel_positions = ["top-center", "bottom-center"] as const
const horizontal_positions = ["left", "center", "right"] as const

function scale_option() {
	return range(100, 50, 200)
}

function default_launcher_icon() {
	const logo = env.logo
	if (!logo) return icons.ui.search

	const display = Gdk.Display.get_default()
	if (!display || !Gtk.IconTheme.get_for_display(display).has_icon(logo))
		return icons.ui.search
	return logo
}

const { options, flush } = create_options(
	{
		autotheme: false,
		scale: scale_option(),
		font: font("SF Pro Display 11"),
		transition: {
			duration: range(200, 0, 2000),
		},

		theme: {
			scheme: choice("dark", ["dark", "light"]),
			dark: {
				bg: "#171717",
				fg: "#eeeeee",
				primary: {
					bg: "#51a4e7",
					fg: "#141414",
				},
				error: {
					bg: "#e55f86",
				},
				widget: "#eeeeee",
				border: "#9a9996",
			},
			light: {
				bg: "#fffffa",
				fg: "#080808",
				primary: {
					bg: "#426ede",
					fg: "#eeeeee",
				},
				error: {
					bg: "#b13558",
				},
				widget: "#080808",
				border: "#080808",
			},

			transparency: range(30, 0, 70),
			widget: {
				opacity: range(94, 0, 100),
			},
			border: {
				width: range(1, 0, 100),
				opacity: range(86, 0, 100),
			},
			shadows: true,
			blur: true,
			neumorphic: true,

			padding: range(8, 0, 50),
			spacing: range(6, 0, 50),
			roundness: range(12, 0, 50),
		},

		bar: {
			position: choice("top-center", panel_positions),
			transparent: false,
			corners: range(50, 0, 100),

			launcher: {
				icon: icon(default_launcher_icon()),
			},
			workspaces: {
				count: range(7, 0, 16),
			},
			taskbar: {
				exclusive: false,
			},
			date: {
				format: "%a %b %-d %H:%M",
			},
			media: {
				preferred: "spotify",
			},
			systray: {
				ignore: ["KDE Connect Indicator", "spotify-client", "spotify"],
			},
		},

		taskbar: {
			location: choice("dock", ["bar", "dock"]),
		},

		dock: {
			mode: choice("static", ["static", "autohide"]),
			position: choice("bottom-center", ["bottom-center", "center-left"]),
			scale: scale_option(),
			trash: true,
		},

		desktop: {
			enabled: true,
			iconSize: choice("medium", ["small", "medium", "large", "extralarge"]),
		},

		launcher: {
			position: choice("top-center", panel_positions),
			margin: range(40, 0, 1000),
			scale: scale_option(),
			apps: {
				max: range(6, 0, 1000),
			},
		},

		favorites: {
			location: choice("both", ["disabled", "dock", "launcher", "both"]),
		},

		overview: {
			scale: scale_option(),
			workspaces: range(7, 0, 16),
		},

		quicksettings: {
			position: choice("right", horizontal_positions),
			width: range(380, 100, 1200),
		},

		datemenu: {
			position: choice("center", horizontal_positions),
		},

		powermenu: {
			layout: choice("line", ["box", "line"]),
			labels: true,
			sleep: "systemctl suspend",
			reboot: "systemctl reboot",
			logout: "hyprctl dispatch 'hl.dsp.exit()'",
			shutdown: "shutdown now",
		},

		osd: {
			position: choice("bottom-center", ["center", "bottom-center"]),
			dismiss: range(1200, 0, 60_000),
		},

		notifications: {
			position: choice("top-right", popup_positions),
			blacklist: ["Spotify", "com.spotify.Client"],
			dismiss: range(3500, 0, 60_000),
		},

		colorpicker: {
			maxColors: range(10, 1, 128),
		},

		hyprland: {
			gaps: range(2.4, 0, 10, false),
			inactiveBorder: "#282828",
		},

		tmux: {
			accent: true,
		},

		asus: {
			ac_hz: range(144, 1, 1000),
			bat_hz: range(60, 1, 1000),
		},
	},
	`${env.paths.cache}/options.json`,
)

export default options

export { flush as flush_options }

export function scaled(px: number): Accessor<number> {
	return options.scale.as((scale) => Math.round((px * scale) / 100))
}

export function scale_factor(
	percent: Accessor<number> = options.scale,
): number {
	return percent() / 100
}

export function shows_favorites(
	location: string,
	surface: "dock" | "launcher",
): boolean {
	return location === surface || location === "both"
}

export function bar_on_top(position: string): boolean {
	return position === "top-center"
}

export function slide_for_position(
	position: string,
): Gtk.RevealerTransitionType {
	return position.startsWith("bottom")
		? Gtk.RevealerTransitionType.SLIDE_UP
		: Gtk.RevealerTransitionType.SLIDE_DOWN
}
