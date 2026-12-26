import app from "$lib/app"

import { createState, onCleanup } from "ags"
import { readFile, writeFileAsync } from "ags/file"
import { Gdk, Gtk } from "ags/gtk4"

import Gio from "gi://Gio"
import GLib from "gi://GLib"

import { debounce, idle } from "$lib/time"
import env from "$lib/env"
import { file_exists } from "$lib/files"
import {
	attempt,
	attempt_async,
	log_error,
	unwrap_or,
	type result,
} from "$lib/result"
import { is_record } from "$lib/json"
import { base_name, is_launcher_path } from "$lib/text"

import {
	clear_clipboard_file_payload,
	create_desktop_folder,
	create_desktop_launcher,
	create_desktop_text_file,
	remove_desktop_entries,
	desktop_path,
	load_desktop_files,
	open_path,
	read_clipboard_file_payload,
	rename_file,
	transfer_desktop_files,
	write_clipboard_file_payload,
	type clipboard_file_payload,
	type desktop_file,
	type desktop_launcher_spec,
	type desktop_transfer_result,
} from "./file_operations"
import {
	expand_grid_metrics,
	free_slots_near,
	move_paths_to_grid,
	move_paths_to_slot,
	pick_positions,
	place_in_free_slots,
	reconcile_grid_positions,
	remap_slots_across_columns,
	slot_count,
	unique_paths,
	type grid_metrics,
	type slot_move,
} from "./grid_geometry"

type desktop_placement = {
	monitor: string
	slot?: number
}

type desktop_layout = {
	placements: Record<string, desktop_placement>
	columns: Record<string, number>
}

export type desktop_grid_data = {
	id: string
	metrics: grid_metrics | null
	files: desktop_file[]
	positions: Record<string, number>
}

type path_entry = { path: string }

const save_error = "desktop.save: Failed to save desktop layout"

export type desktop_entry_spec =
	| { kind: "folder" }
	| { kind: "file" }
	| ({ kind: "launcher" } & desktop_launcher_spec)

const cache_file = `${env.paths.cache}/desktop-layout.json`
export const default_monitor = "monitor:default"
const layout_save_delay_ms = 500
const desktop_refresh_delay_ms = 120

function normalize_monitor_id(monitor_id: string): string {
	const normalized = monitor_id.trim().toLowerCase()
	return normalized || default_monitor
}

function sanitize_optional_slot(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? Math.max(0, Math.floor(value))
		: undefined
}

function sanitize_slot(value: unknown): number {
	return sanitize_optional_slot(value) ?? 0
}

function sanitize_column_count(value: unknown): number | undefined {
	const columns = sanitize_slot(value)
	return columns > 0 ? columns : undefined
}

function decode_layout(value: unknown): desktop_layout {
	const layout: desktop_layout = { placements: {}, columns: {} }
	if (!is_record(value)) return layout

	if (is_record(value.placements))
		for (const [path, raw_placement] of Object.entries(value.placements)) {
			if (!path || !is_record(raw_placement)) continue

			const monitor = normalize_monitor_id(
				typeof raw_placement.monitor === "string" ? raw_placement.monitor : "",
			)
			const slot = sanitize_optional_slot(raw_placement.slot)
			layout.placements[path] = slot == null ? { monitor } : { monitor, slot }
		}

	if (is_record(value.columns))
		for (const [raw_id, raw_columns] of Object.entries(value.columns)) {
			const columns = sanitize_column_count(raw_columns)
			if (columns) layout.columns[normalize_monitor_id(raw_id)] = columns
		}
	return { ...layout, columns: owned_columns(layout) }
}

function owned_columns(layout: desktop_layout): Record<string, number> {
	const owners = new Set(
		Object.values(layout.placements).map((placement) => placement.monitor),
	)
	const columns: Record<string, number> = {}

	for (const [id, count] of Object.entries(layout.columns))
		if (owners.has(id)) columns[id] = count
	return columns
}

function load_layout(): desktop_layout {
	if (!file_exists(cache_file)) return decode_layout({})

	const parsed = attempt((): unknown =>
		JSON.parse(readFile(cache_file) || "{}"),
	)
	return decode_layout(
		unwrap_or(parsed, {}, "desktop.load_layout: Failed to load desktop layout"),
	)
}

function with_placements(
	layout: desktop_layout,
	placements: Record<string, desktop_placement>,
): desktop_layout {
	if (placements_equal(layout.placements, placements)) return layout
	return { ...layout, placements }
}

function placements_equal(
	a: Record<string, desktop_placement>,
	b: Record<string, desktop_placement>,
): boolean {
	const paths = Object.keys(a)
	return (
		paths.length === Object.keys(b).length &&
		paths.every(
			(path) =>
				a[path].monitor === b[path]?.monitor && a[path].slot === b[path]?.slot,
		)
	)
}

function positions_of(
	layout: desktop_layout,
	id: string,
): Record<string, number> {
	const positions: Record<string, number> = {}
	for (const [path, placement] of Object.entries(layout.placements))
		if (placement.monitor === id && placement.slot != null)
			positions[path] = placement.slot
	return positions
}

function slots_beyond(
	layout: desktop_layout,
	id: string,
	metrics: grid_metrics,
	keep: (path: string) => boolean = () => true,
): Record<string, number> {
	return Object.fromEntries(
		Object.entries(positions_of(layout, id)).filter(
			([path, slot]) => slot >= slot_count(metrics) && keep(path),
		),
	)
}

function files_on_monitor<T extends path_entry>(
	layout: desktop_layout,
	files: T[],
	id: string,
): T[] {
	return files.filter((file) => layout.placements[file.path]?.monitor === id)
}

function fallback_monitor(layout: desktop_layout): string {
	return (
		Object.keys(layout.columns)[0] ??
		Object.values(layout.placements)[0]?.monitor ??
		default_monitor
	)
}

function assign_paths(
	layout: desktop_layout,
	paths: string[],
	monitor_id: string,
): desktop_layout {
	const monitor = normalize_monitor_id(monitor_id)
	const placements = { ...layout.placements }

	for (const path of unique_paths(paths)) {
		const current = placements[path]
		placements[path] =
			current?.monitor === monitor && current.slot != null
				? { monitor, slot: current.slot }
				: { monitor }
	}
	return with_placements(layout, placements)
}

function set_positions(
	layout: desktop_layout,
	id: string,
	positions: Record<string, number>,
): desktop_layout {
	const placements = { ...layout.placements }

	for (const [path, placement] of Object.entries(placements)) {
		if (placement.monitor !== id) continue

		placements[path] =
			path in positions
				? { monitor: id, slot: sanitize_slot(positions[path]) }
				: { monitor: id }
	}
	return with_placements(layout, placements)
}

function set_column_count(
	layout: desktop_layout,
	id: string,
	columns: number,
): desktop_layout {
	if (layout.columns[id] === columns) return layout
	return { ...layout, columns: { ...layout.columns, [id]: columns } }
}

const pending_renames = new Map<string, string>()

function sync_paths(
	layout: desktop_layout,
	files: path_entry[],
): desktop_layout {
	const valid_paths = new Set(files.map((file) => file.path))
	const placements: Record<string, desktop_placement> = {}

	for (const path of valid_paths) {
		const source = pending_renames.get(path)
		if (layout.placements[path]) placements[path] = layout.placements[path]
		else if (source && !valid_paths.has(source) && layout.placements[source])
			placements[path] = layout.placements[source]
	}
	pending_renames.clear()
	return with_placements(layout, placements)
}

function rename_placement(
	layout: desktop_layout,
	old_path: string,
	new_path: string,
): desktop_layout {
	const placement = layout.placements[old_path]
	if (!placement || !old_path || !new_path || old_path === new_path)
		return layout

	const placements = { ...layout.placements, [new_path]: placement }
	delete placements[old_path]
	return { ...layout, placements }
}

const [desktop_files, set_desktop_files] = createState<desktop_file[]>([])
const [desktop_layout, set_desktop_layout] = createState(load_layout())

const [grid_metrics, set_grid_metrics] = createState<
	Record<string, grid_metrics>
>({})

const [connected_monitors, set_connected_monitors] = createState<string[]>([])

const [selected, set_selected] = createState<string[]>([])

const [rename_path, set_rename_path] = createState<string | null>(null)
const [rename_value, set_rename_value] = createState("")
const roots = new Set<Gtk.Widget>()

const [desktop_clipboard, set_desktop_clipboard] =
	createState<clipboard_file_payload | null>(null)

export { desktop_clipboard }

const clipboard = Gdk.Display.get_default()?.get_clipboard()

const clipboard_handler = clipboard?.connect("changed", () => {
	set_desktop_clipboard(null)
})

let dirty = false
let writing: Promise<void> | null = null

function serialize_layout() {
	const layout = desktop_layout.peek()
	return JSON.stringify({ ...layout, columns: owned_columns(layout) }, null, 2)
}

async function write_layout() {
	while (dirty) {
		dirty = false
		const written = await attempt_async(() =>
			writeFileAsync(cache_file, serialize_layout()),
		)
		if (!log_error(written, save_error)) {
			dirty = true
			break
		}
	}

	writing = null
}

export function flush_layout() {
	save_layout.cancel()
	if (!writing && dirty) writing = write_layout()
	return writing
}

const save_layout = debounce(layout_save_delay_ms, () => {
	void flush_layout()
})

function update_layout(next: desktop_layout): void {
	if (next === desktop_layout.peek()) return

	set_desktop_layout(next)
	dirty = true
	save_layout.call()
}

function remap_columns(
	layout: desktop_layout,
	id: string,
	files: desktop_file[],
	metrics: grid_metrics,
): desktop_layout {
	const previous_columns = layout.columns[id]
	if (!previous_columns || previous_columns === metrics.columns) return layout

	const owned = files_on_monitor(layout, files, id)
	const remapped = remap_slots_across_columns(
		positions_of(layout, id),
		previous_columns,
		metrics.columns,
		slot_count(expand_grid_metrics(metrics, owned.length)),
	)
	return set_positions(layout, id, remapped)
}

function apply_grid_metrics(
	layout: desktop_layout,
	id: string,
	files: desktop_file[],
	metrics: grid_metrics,
): desktop_layout {
	const remapped = set_column_count(
		remap_columns(layout, id, files, metrics),
		id,
		metrics.columns,
	)

	const owned = files_on_monitor(remapped, files, id)
	const expanded = expand_grid_metrics(metrics, owned.length)
	const positions = reconcile_grid_positions(
		owned,
		positions_of(remapped, id),
		slot_count(expanded),
		expanded.columns,
	)
	return set_positions(remapped, id, {
		...positions,
		...slots_beyond(remapped, id, expanded),
	})
}

function normalize_known_positions(
	layout: desktop_layout,
	files: desktop_file[],
): desktop_layout {
	let next = layout
	const primary = connected_monitors.peek()[0]
	if (primary) {
		const placements = { ...layout.placements }
		for (const { path } of files) {
			const current = placements[path]
			if (!current || current.monitor === default_monitor)
				placements[path] = { ...current, monitor: primary }
		}
		next = with_placements(layout, placements)
	}

	for (const [id, metrics] of Object.entries(grid_metrics.peek()))
		next = apply_grid_metrics(next, id, files, metrics)
	return next
}

let reload_sequence = 0
let has_loaded_files = false

async function reload_desktop_files(): Promise<void> {
	const sequence = ++reload_sequence
	const result = await load_desktop_files()
	if (sequence !== reload_sequence) return
	if (
		!log_error(
			result,
			"desktop.load_desktop_files: Failed to load desktop files",
		)
	)
		return

	const files = result.value
	const next = sync_paths(desktop_layout.peek(), files)

	has_loaded_files = true
	update_layout(next)
	show_with_drops(files)
}

function forget_paths(gone: (path: string) => boolean): void {
	set_selected(selected.peek().filter((path) => !gone(path)))

	const renamed_path = rename_path.peek()
	if (renamed_path && gone(renamed_path)) set_rename_path(null)
}

function show_desktop_files(files: desktop_file[]): void {
	set_desktop_files(files)
	const valid = new Set(files.map((file) => file.path))
	forget_paths((path) => !valid.has(path))
}

const refresh_desktop_files = debounce(
	desktop_refresh_delay_ms,
	reload_desktop_files,
)
let desktop_directory_monitor: Gio.FileMonitor | null = null
let desktop_parent_monitor: Gio.FileMonitor | null = null
let active_transfers = 0

function begin_desktop_transfer(): void {
	active_transfers++
	refresh_desktop_files.cancel()
}

type desktop_drop = {
	paths: string[]
	monitor_id: string
	point: { x: number; y: number }
}

let pending_drops: desktop_drop[] = []

function place_drop(
	{ paths, monitor_id, point }: desktop_drop,
	settled: desktop_file[],
): void {
	const { id, files, metrics, positions } = desktop_grid_of(monitor_id)
	if (!metrics) return

	const layout = desktop_layout.peek()
	const grown = expand_grid_metrics(metrics, files.length + paths.length)
	const settled_positions = reconcile_grid_positions(
		files,
		{ ...positions, ...slots_beyond(layout, id, metrics) },
		slot_count(grown),
		grown.columns,
	)
	const slots = free_slots_near(
		point,
		paths.length,
		Object.values(settled_positions),
		grown,
	)
	const placements = { ...layout.placements }
	for (const [index, slot] of slots.entries())
		placements[paths[index]] = { monitor: id, slot }
	update_layout(with_placements(layout, placements))
	set_desktop_files(settled)
}

function show_with_drops(files: desktop_file[]): void {
	const listed = new Set(files.map((file) => file.path))
	const drops = pending_drops
		.map((drop) => ({
			...drop,
			paths: unique_paths(drop.paths).filter((path) => listed.has(path)),
		}))
		.filter((drop) => drop.paths.length > 0)
	const has_grid = ({ monitor_id }: desktop_drop) =>
		!!grid_metrics.peek()[normalize_monitor_id(monitor_id)]
	const unlisted = pending_drops
		.map((drop) => ({
			...drop,
			paths: drop.paths.filter((path) => !listed.has(path)),
		}))
		.filter((drop) => active_transfers > 0 && drop.paths.length > 0)
	pending_drops = [...unlisted, ...drops.filter((drop) => !has_grid(drop))]

	const ready = drops.filter(has_grid)
	const unplaced = new Set(ready.flatMap((drop) => drop.paths))
	const settled = () => files.filter((file) => !unplaced.has(file.path))
	update_layout(normalize_known_positions(desktop_layout.peek(), settled()))
	set_desktop_files(settled())

	for (const drop of ready) {
		for (const path of drop.paths) unplaced.delete(path)
		place_drop(drop, settled())
	}
	show_desktop_files(files)
}

async function finish_desktop_transfer(
	created_paths: string[],
	monitor_id: string,
	point?: { x: number; y: number },
): Promise<void> {
	if (created_paths.length > 0) {
		if (point) pending_drops.push({ paths: created_paths, monitor_id, point })
		update_layout(
			assign_paths(desktop_layout.peek(), created_paths, monitor_id),
		)
	}

	active_transfers = Math.max(0, active_transfers - 1)
	if (active_transfers === 0) await reload_desktop_files()
}

function nearest_existing(file: Gio.File | null): Gio.File | null {
	let current = file
	while (current && !current.query_exists(null)) current = current.get_parent()
	return current
}

function parent_watch_stale(
	watched: Gio.File,
	direct_parent: Gio.File | null,
): boolean {
	if (Gio.File.new_for_path(desktop_path).query_exists(null)) return true
	if (!direct_parent?.query_exists(null)) return false
	return !watched.equal(direct_parent)
}

function on_parent_changed(
	watched: Gio.File,
	direct_parent: Gio.File | null,
): void {
	if (!parent_watch_stale(watched, direct_parent)) return

	desktop_parent_monitor?.cancel()
	desktop_parent_monitor = null
	watch_desktop_directory()
	void reload_desktop_files()
}

function watch_desktop_parent(): void {
	const direct_parent = Gio.File.new_for_path(desktop_path).get_parent()
	const watched = nearest_existing(direct_parent)
	if (!watched) return

	const connected = attempt(() => {
		desktop_parent_monitor = watched.monitor_directory(
			Gio.FileMonitorFlags.NONE,
			null,
		)
		desktop_parent_monitor.connect("changed", () =>
			on_parent_changed(watched, direct_parent),
		)
	})
	log_error(
		connected,
		"desktop.watch_desktop_dir: Failed to watch desktop parent",
	)
}

function on_desktop_changed(directory: Gio.File): void {
	if (directory.query_exists(null)) {
		if (active_transfers === 0) refresh_desktop_files.call()
		return
	}

	desktop_directory_monitor?.cancel()
	desktop_directory_monitor = null
	reload_sequence++
	pending_renames.clear()
	refresh_desktop_files.cancel()

	has_loaded_files = false
	show_desktop_files([])
	watch_desktop_directory()
}

function follow_rename(
	source: string | null,
	target: string | null | undefined,
) {
	if (!source || !target) return
	const placements = desktop_layout.peek().placements
	const original = pending_renames.get(source) ?? source
	if (!placements[original] || placements[target]) return
	if (base_name(target).startsWith(".")) return

	reload_sequence++
	pending_renames.delete(source)
	pending_renames.set(target, original)
}

function watch_desktop(directory: Gio.File): void {
	const connected = attempt(() => {
		desktop_directory_monitor = directory.monitor_directory(
			Gio.FileMonitorFlags.WATCH_MOVES,
			null,
		)
		desktop_directory_monitor.connect(
			"changed",
			(_monitor, file, other, event) => {
				if (event === Gio.FileMonitorEvent.RENAMED)
					follow_rename(file.get_path(), other?.get_path())

				on_desktop_changed(directory)
			},
		)
	})
	log_error(
		connected,
		"desktop.watch_desktop_dir: Failed to watch desktop directory",
	)
}

function watch_desktop_directory(): void {
	if (desktop_directory_monitor) return

	const directory = Gio.File.new_for_path(desktop_path)
	if (directory.query_exists(null)) watch_desktop(directory)
	else if (!desktop_parent_monitor) watch_desktop_parent()
}

export function desktop_file_by_path(path: string): desktop_file | undefined {
	return desktop_files().find((file) => file.path === path)
}

function orphaned_files(
	layout: desktop_layout,
	files: desktop_file[],
	id: string,
): desktop_file[] {
	const connected = connected_monitors()
	if (connected[0] !== id) return []

	const orphans = files.filter((file) => {
		const owner = layout.placements[file.path]?.monitor
		if (!owner || owner === id) return false
		return !connected.includes(owner)
	})

	const saved_slot = (file: desktop_file) =>
		layout.placements[file.path]?.slot ?? Number.MAX_SAFE_INTEGER
	return orphans.sort((left, right) => {
		const left_slot = saved_slot(left)
		const right_slot = saved_slot(right)
		if (left_slot === right_slot) return left.name.localeCompare(right.name)
		return left_slot - right_slot
	})
}

export function desktop_grid_of(monitor_id: string): desktop_grid_data {
	const id = normalize_monitor_id(monitor_id)
	const layout = desktop_layout()
	const files = desktop_files()
	const owned_files = files_on_monitor(layout, files, id)
	const saved_positions = positions_of(layout, id)
	const base_metrics = grid_metrics()[id]
	if (!base_metrics)
		return { id, metrics: null, files: owned_files, positions: saved_positions }

	const orphans = orphaned_files(layout, files, id)
	const metrics = expand_grid_metrics(
		base_metrics,
		owned_files.length + orphans.length,
	)
	if (!has_loaded_files)
		return { id, metrics, files: owned_files, positions: saved_positions }

	const owned_positions = reconcile_grid_positions(
		owned_files,
		saved_positions,
		slot_count(metrics),
		metrics.columns,
	)
	if (orphans.length === 0)
		return { id, metrics, files: owned_files, positions: owned_positions }

	const projected = place_in_free_slots(
		orphans.map((file) => [file.path, layout.placements[file.path]?.slot]),
		Object.values(owned_positions),
		slot_count(metrics),
	)
	return {
		id,
		metrics,
		files: [
			...owned_files,
			...orphans.filter((file) => file.path in projected),
		],
		positions: { ...owned_positions, ...projected },
	}
}

export function resize_desktop_grid(
	monitor_id: string,
	metrics: grid_metrics,
): void {
	const id = normalize_monitor_id(monitor_id)
	const previous = grid_metrics.peek()[id]
	if (
		previous &&
		(Object.keys(metrics) as (keyof grid_metrics)[]).every(
			(key) => previous[key] === metrics[key],
		)
	)
		return

	set_grid_metrics({ ...grid_metrics.peek(), [id]: metrics })
	if (!has_loaded_files) return

	update_layout(
		apply_grid_metrics(
			desktop_layout.peek(),
			id,
			desktop_files.peek(),
			metrics,
		),
	)
	if (pending_drops.length) show_with_drops(desktop_files.peek())
}

export function set_desktop_monitors(ids: string[]) {
	const next = ids.map(normalize_monitor_id)
	const previous = connected_monitors.peek()
	if (
		previous.length === next.length &&
		previous.every((id, index) => next[index] === id)
	)
		return

	const current = grid_metrics.peek()
	const stale = Object.keys(current).filter((key) => !next.includes(key))
	if (stale.length) {
		const remaining = { ...current }
		for (const key of stale) delete remaining[key]
		set_grid_metrics(remaining)
	}

	set_connected_monitors(next)
	if (has_loaded_files && !previous.length && next.length)
		update_layout(
			normalize_known_positions(desktop_layout.peek(), desktop_files.peek()),
		)
}

export function monitor_of_desktop_path(path: string): string | null {
	return path ? (desktop_layout.peek().placements[path]?.monitor ?? null) : null
}

function move_within_grid(
	target: desktop_grid_data,
	metrics: grid_metrics,
	move: slot_move,
): Record<string, number> {
	return move_paths_to_slot(
		{
			positions: target.positions,
			columns: metrics.columns,
			slot_count: slot_count(metrics),
		},
		target.files,
		move,
	)
}

function move_across_grids(
	layout: desktop_layout,
	source_id: string,
	target: desktop_grid_data,
	metrics: grid_metrics,
	move: slot_move,
): Record<string, number> {
	const visible_paths = new Set(target.files.map((file) => file.path))
	const incoming = move.paths.filter((path) => !visible_paths.has(path))
	const expanded = expand_grid_metrics(
		metrics,
		target.files.length + incoming.length,
	)

	const positions = { ...target.positions }
	for (const path of move.paths) delete positions[path]

	const connected = connected_monitors.peek()
	const source = {
		positions: positions_of(layout, source_id),
		columns: layout.columns[source_id] ?? expanded.columns,
	}

	if (connected.length && !connected.includes(source_id)) {
		const primary = desktop_grid_of(connected[0])
		if (primary.metrics && primary.positions[move.anchor_path] != null) {
			source.positions = primary.positions
			source.columns = primary.metrics.columns
		}
	}
	return move_paths_to_grid(
		source,
		{
			positions,
			columns: expanded.columns,
			slot_count: slot_count(expanded),
		},
		move,
	)
}

export function move_desktop_files(opts: {
	to: string
	paths: string[]
	slot: number
	anchor?: string
}): void {
	const paths = unique_paths(opts.paths)
	if (paths.length === 0) return

	const target_id = normalize_monitor_id(opts.to)
	const target = desktop_grid_of(target_id)
	if (!target.metrics) return

	pending_drops = pending_drops.map((drop) => ({
		...drop,
		paths: drop.paths.filter((path) => !paths.includes(path)),
	}))

	const layout = desktop_layout.peek()
	const move = {
		paths,
		anchor_path: opts.anchor ?? paths[0],
		target_slot: opts.slot,
	}

	const source_id =
		layout.placements[move.anchor_path]?.monitor ??
		layout.placements[paths[0]]?.monitor ??
		target_id
	const moved = paths.every((path) => target.positions[path] != null)
		? move_within_grid(target, target.metrics, move)
		: move_across_grids(layout, source_id, target, target.metrics, move)

	const reassigned = assign_paths(layout, paths, target_id)
	const owned_paths = new Set(
		files_on_monitor(reassigned, desktop_files.peek(), target_id).map(
			(file) => file.path,
		),
	)
	update_layout(
		set_positions(reassigned, target_id, {
			...pick_positions(owned_paths, moved),
			...slots_beyond(
				layout,
				target_id,
				target.metrics,
				(path) => moved[path] === target.positions[path],
			),
		}),
	)
}

export async function open_desktop_files(paths: string[]): Promise<void> {
	for (const path of paths) {
		if (!path) continue

		log_error(
			await open_path(path),
			"desktop.open: Failed to open desktop file",
		)
	}
}

function put_on_clipboard(operation: "copy" | "cut", paths: string[]): void {
	const payload = { operation, paths: unique_paths(paths) }
	if (payload.paths.length === 0) return

	if (
		log_error(
			write_clipboard_file_payload(payload),
			"desktop.set_clipboard_files: Failed to set desktop clipboard",
		)
	)
		set_desktop_clipboard(payload)
}

export function copy_desktop_files(paths: string[]): void {
	put_on_clipboard("copy", paths)
}

export function cut_desktop_files(paths: string[]): void {
	put_on_clipboard("cut", paths)
}

function same_files(left: string[], right: string[]): boolean {
	return left.join("\0") === right.join("\0")
}

function clipboard_untouched(original_content: unknown): boolean {
	if (!clipboard?.is_local()) return false
	return original_content === clipboard.get_content()
}

function forget_cut(
	local: clipboard_file_payload,
	system: clipboard_file_payload | null,
	original_content: unknown,
	failure: string,
) {
	const still_ours =
		system?.operation === "cut" &&
		clipboard_untouched(original_content) &&
		same_files(system.paths, local.paths)
	if (still_ours && !log_error(clear_clipboard_file_payload(), failure)) return

	set_desktop_clipboard(null)
}

export async function cancel_desktop_cut(): Promise<void> {
	const original_content = clipboard?.get_content()
	const local = desktop_clipboard.peek()
	const current = await read_clipboard_file_payload()
	if (local?.operation !== "cut" || local !== desktop_clipboard.peek()) return

	forget_cut(
		local,
		current,
		original_content,
		"desktop.clear_clipboard_files: Failed to clear desktop clipboard",
	)
}

export async function paste_desktop_files(monitor_id: string): Promise<void> {
	const original_content = clipboard?.get_content()
	const local = desktop_clipboard.peek()
	const payload = await read_clipboard_file_payload()
	if (!payload?.paths.length) return

	const result = await import_files_to_desktop({
		paths: payload.paths,
		to: monitor_id.trim() || fallback_monitor(desktop_layout.peek()),
		operation: payload.operation === "cut" ? "move" : "copy",
		from_clipboard: true,
	})

	if (
		result.failures.length ||
		payload.operation !== "cut" ||
		local?.operation !== "cut" ||
		local !== desktop_clipboard.peek()
	)
		return

	forget_cut(
		local,
		payload,
		original_content,
		"desktop.paste_files: Failed to clear moved clipboard files",
	)
}

function landed_paths(
	result: desktop_transfer_result,
	cut_paths: string[],
	existing: Set<string>,
): string[] {
	const visible_paths = [
		...result.created_paths,
		...result.failures.flatMap((failure) =>
			failure.destination && !existing.has(failure.destination)
				? [failure.destination]
				: [],
		),
	]

	if (!cut_paths.length) return visible_paths

	const failed = new Set(result.failures.map((failure) => failure.path))
	for (const path of cut_paths) {
		if (failed.has(path)) continue
		if (path.slice(0, path.lastIndexOf("/")) !== desktop_path) continue
		if (desktop_file_by_path(path)) visible_paths.push(path)
	}
	return visible_paths
}

export async function import_files_to_desktop(opts: {
	paths: string[]
	to: string
	operation: "copy" | "move"
	point?: { x: number; y: number }
	from_clipboard?: boolean
}): Promise<desktop_transfer_result> {
	let visible_paths: string[] = []
	const existing = new Set(desktop_files.peek().map((file) => file.path))
	begin_desktop_transfer()
	try {
		const result = await transfer_desktop_files({
			paths: opts.paths,
			operation: opts.operation,
		})

		const cut = opts.from_clipboard && opts.operation === "move"
		visible_paths = landed_paths(result, cut ? opts.paths : [], existing)
		if (result.failures.length > 0)
			console.error(
				"desktop.import_files: Failed to import some desktop files",
				result.failures,
			)
		return result
	} finally {
		await finish_desktop_transfer(visible_paths, opts.to, opts.point)
	}
}

export async function remove_desktop_files(
	paths: string[],
	opts: { permanently?: boolean } = {},
): Promise<void> {
	if (paths.length === 0) return

	interaction_generation++
	const result = await remove_desktop_entries(paths, opts)
	if (result.failures.length)
		console.error("desktop.remove: Failed to remove files", result.failures)

	const removed = new Set(result.removed_paths)
	forget_paths((path) => removed.has(path))
	await reload_desktop_files()
}

function create_entry(spec: desktop_entry_spec): Promise<result<string>> {
	if (spec.kind === "folder") return create_desktop_folder()
	if (spec.kind === "file") return create_desktop_text_file()
	return create_desktop_launcher(spec)
}

const pending_creations = new Set<Promise<string | null>>()
let stopping_creations = false

export function stop_desktop_creations() {
	stopping_creations = true
	return Promise.all(pending_creations)
}

export function resume_desktop_creations() {
	stopping_creations = false
}

export function create_desktop_entry(
	monitor_id: string,
	spec: desktop_entry_spec,
): Promise<string | null> {
	if (stopping_creations) return Promise.resolve(null)

	const pending = create_and_place(monitor_id, spec)
	pending_creations.add(pending)
	return pending.finally(() => pending_creations.delete(pending))
}

async function create_and_place(
	monitor_id: string,
	spec: desktop_entry_spec,
): Promise<string | null> {
	const result = await create_entry(spec)
	if (
		!log_error(result, `desktop.create: Failed to create desktop ${spec.kind}`)
	)
		return null

	update_layout(assign_paths(desktop_layout.peek(), [result.value], monitor_id))
	void reload_desktop_files()
	return result.value
}

function renamed_file(file: desktop_file, path: string): desktop_file {
	return {
		...file,
		path,
		name: base_name(path),
		display_name: is_launcher_path(path) ? file.display_name : undefined,
	}
}

function commit_rename(): string | null {
	const target = rename_path.peek()
	const name = rename_value.peek().trim()
	if (!target || !name || base_name(target) === name) return null

	const result = rename_file(target, name)
	if (!log_error(result, "desktop.rename: Failed to rename desktop file"))
		return null

	const path = result.value
	publish_rename(target, path)
	if (active_transfers === 0) refresh_desktop_files.call()
	return path
}

function publish_rename(target: string, path: string) {
	reload_sequence++
	update_layout(rename_placement(desktop_layout.peek(), target, path))
	set_desktop_files(
		desktop_files
			.peek()
			.map((file) => (file.path === target ? renamed_file(file, path) : file)),
	)
}

let interaction_generation = 0

export const desktop_interaction = {
	selected,

	get generation() {
		return interaction_generation
	},
	invalidate_pending_rename() {
		interaction_generation++
	},
	select(paths: string[]) {
		interaction_generation++
		set_selected(paths)
	},

	redraw() {
		idle(() => {
			for (const root of roots) root.queue_draw()
		})
	},
	register_root(root: Gtk.Widget) {
		roots.add(root)
		onCleanup(() => roots.delete(root))
	},
	rename: {
		path: rename_path,
		value: rename_value,
		set_value: set_rename_value,
		begin(path: string) {
			const generation = ++interaction_generation
			const open = () => {
				if (generation !== interaction_generation) return

				set_rename_value(base_name(path))
				set_rename_path(path)
			}

			if (rename_path.peek() === path) {
				set_rename_path(null)
				idle(open)
			} else {
				open()
			}
			set_selected([path])
		},
		commit() {
			interaction_generation++
			const path = commit_rename()
			if (path) set_selected([path])
			set_rename_path(null)
		},
		cancel() {
			interaction_generation++
			set_rename_path(null)
		},
	},
}

void reload_desktop_files()

watch_desktop_directory()

app.connect("shutdown", () => {
	if (clipboard && clipboard_handler) clipboard.disconnect(clipboard_handler)
	desktop_parent_monitor?.cancel()
	desktop_parent_monitor = null
	desktop_directory_monitor?.cancel()
	desktop_directory_monitor = null
	refresh_desktop_files.cancel()

	save_layout.cancel()
	if (!dirty) return

	const saved = attempt(() =>
		GLib.file_set_contents(cache_file, serialize_layout()),
	)
	if (log_error(saved, save_error) && !saved.value)
		console.error(save_error, new Error("Layout write returned false"))
})
