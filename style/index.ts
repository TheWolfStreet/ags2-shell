import app from "$lib/app"

import { Gtk, Gdk } from "ags/gtk4"

import Gio from "gi://Gio"
import GLib from "gi://GLib"

import env from "$lib/env"
import { file_exists, watch_file } from "$lib/files"
import { log_error } from "$lib/result"
import { subscribe_options } from "$lib/option_schema"

import options from "$shell/options"

import { build_runtime_css } from "./runtime_css"

const runtime_css_coalesce_ms = 20

let css_file_path = ""
let runtime_css_source_id: number | undefined
let last_runtime_css_content = ""

let static_provider: Gtk.CssProvider | undefined
let runtime_provider: Gtk.CssProvider | undefined
let css_monitor: Gio.FileMonitor | null = null

app.connect("shutdown", stop_watching_static_css)

function add_provider(display: Gdk.Display, provider: Gtk.CssProvider) {
	Gtk.StyleContext.add_provider_for_display(
		display,
		provider,
		Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
	)
}

function load_static_css() {
	if (!static_provider) return false
	if (!file_exists(css_file_path)) {
		console.error(`style.reset: CSS file not found: ${css_file_path}`)
		return false
	}

	static_provider.load_from_path(css_file_path)
	return true
}

function install_providers() {
	const display = Gdk.Display.get_default()
	if (!display) return

	if (!static_provider) {
		static_provider = new Gtk.CssProvider()
		add_provider(display, static_provider)
	}
	if (!load_static_css()) return

	last_runtime_css_content = build_runtime_css()
	runtime_provider = new Gtk.CssProvider()
	runtime_provider.load_from_string(last_runtime_css_content)
	add_provider(display, runtime_provider)
}

function apply_runtime_css() {
	if (!runtime_provider) {
		install_providers()
		return
	}

	const content = build_runtime_css()
	if (content === last_runtime_css_content) return

	runtime_provider.load_from_string(content)
	last_runtime_css_content = content
}

function schedule_runtime_css() {
	if (runtime_css_source_id !== undefined) return

	runtime_css_source_id = GLib.timeout_add(
		GLib.PRIORITY_DEFAULT,
		runtime_css_coalesce_ms,
		() => {
			runtime_css_source_id = undefined
			apply_runtime_css()
			return GLib.SOURCE_REMOVE
		},
	)
}

function stop_watching_static_css() {
	css_monitor?.cancel()
	css_monitor = null
}

function watch_static_css() {
	stop_watching_static_css()
	const watched = watch_file(
		css_file_path,
		Gio.FileMonitorFlags.WATCH_MOVES,
		() => {
			if (runtime_provider) load_static_css()
			else apply_runtime_css()
		},
	)
	if (!log_error(watched, "style.watch: Failed to monitor compiled CSS")) return

	css_monitor = watched.value
}

export function init_css() {
	const bundled_style_dir = typeof STYLE_DIR !== "undefined" ? STYLE_DIR : null
	const config_dir =
		GLib.getenv("AGS2SHELL_STYLES") ?? bundled_style_dir ?? env.paths.config
	css_file_path = GLib.build_filenamev([
		config_dir,
		"style",
		"compile",
		"main.css",
	])

	subscribe_options(
		[
			options.scale,
			options.font,
			options.theme,
			options.bar.corners,
			options.hyprland.gaps,
			options.transition.duration,
		],
		schedule_runtime_css,
	)

	apply_runtime_css()
	watch_static_css()
}
