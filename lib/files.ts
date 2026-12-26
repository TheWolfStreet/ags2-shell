import Gio from "gi://Gio"
import GLib from "gi://GLib"
import type GdkPixbuf from "gi://GdkPixbuf"

import { attempt, confirmed, err, ok, type result } from "$lib/result"

export const max_image_bytes = 64 * 1024 * 1024
const max_image_dimension = 8192
const max_image_pixels = 40_000_000

export function file_size(path: string): result<number> {
	return attempt(() =>
		Gio.File.new_for_path(path)
			.query_info("standard::size", Gio.FileQueryInfoFlags.NONE, null)
			.get_size(),
	)
}

export function file_exists(path: string) {
	return GLib.file_test(path, GLib.FileTest.EXISTS)
}

export function local_file_uri_path(uri: string): result<string | null> {
	const authority = /^file:\/\/([^/]*)/i.exec(uri)?.[1]
	if (authority && authority.toLowerCase() !== "localhost") return ok(null)

	return attempt(() => Gio.File.new_for_uri(uri).get_path())
}

export function watch_file(
	path: string,
	flags: Gio.FileMonitorFlags,
	changed: () => void,
): result<Gio.FileMonitor> {
	const watched = attempt(() =>
		Gio.File.new_for_path(GLib.path_get_dirname(path)).monitor_directory(
			flags,
			null,
		),
	)
	if (!watched.ok) return watched

	watched.value.connect("changed", (_monitor, file, other) => {
		if (file.get_path() === path || other?.get_path() === path) changed()
	})
	return watched
}

export function is_io_error(error: unknown, code: number): boolean {
	return (
		error instanceof GLib.Error && error.matches(Gio.io_error_quark(), code)
	)
}

export function is_exists_error(error: unknown): boolean {
	return is_io_error(error, Gio.IOErrorEnum.EXISTS)
}

export function is_not_found_error(error: unknown): boolean {
	return is_io_error(error, Gio.IOErrorEnum.NOT_FOUND)
}

function check_file_type(
	file: Gio.File,
	expected: Gio.FileType,
	failure: string,
): result<void> {
	const kind = attempt(() =>
		file
			.query_info("standard::type", Gio.FileQueryInfoFlags.NONE, null)
			.get_file_type(),
	)
	if (!kind.ok) return kind
	if (kind.value === expected) return ok(undefined)
	return err(failure)
}

export function ensure_directory(path: string): result<void> {
	const file = Gio.File.new_for_path(path)
	const created = attempt(() => file.make_directory_with_parents(null))
	if (created.ok) return ok(undefined)
	if (is_exists_error(created.err))
		return check_file_type(
			file,
			Gio.FileType.DIRECTORY,
			`Not a directory: ${path}`,
		)
	return created
}

export function ensure_file(
	path: string,
	{ exclusive = false } = {},
): result<void> {
	const file = Gio.File.new_for_path(path)
	const parent = file.get_parent()?.get_path()

	if (parent) {
		const ready = ensure_directory(parent)
		if (!ready.ok) return ready
	}

	const created = attempt(() => file.create(Gio.FileCreateFlags.PRIVATE, null))
	if (!created.ok && !exclusive && is_exists_error(created.err))
		return check_file_type(
			file,
			Gio.FileType.REGULAR,
			`Not a regular file: ${path}`,
		)
	if (!created.ok) return created

	return confirmed(
		attempt(() => created.value.close(null)),
		`Could not close created file: ${path}`,
	)
}

export function valid_image_dimensions(width: number, height: number) {
	return (
		width > 0 &&
		height > 0 &&
		width <= max_image_dimension &&
		height <= max_image_dimension &&
		width * height <= max_image_pixels
	)
}

export type image_info = [GdkPixbuf.PixbufFormat | null, number, number]

export function valid_image([format, width, height]: image_info): boolean {
	return Boolean(format) && valid_image_dimensions(width, height)
}

type file_signature = { value: string; size: number }

function signature_of(info: Gio.FileInfo): file_signature {
	const size = info.get_size()
	const value = [
		size,
		info.get_attribute_uint64("time::modified"),
		info.get_attribute_uint32("time::modified-usec"),
		info.get_attribute_string("etag::value") ?? "",
	].join(":")
	return { value, size }
}

export function query_file_signature(
	path: string,
): result<file_signature | null> {
	const info = attempt(() =>
		Gio.File.new_for_path(path).query_info(
			"standard::type,standard::size,time::modified,time::modified-usec,etag::value",
			Gio.FileQueryInfoFlags.NONE,
			null,
		),
	)

	if (info.ok) {
		if (info.value.get_file_type() !== Gio.FileType.REGULAR) return ok(null)
		return ok(signature_of(info.value))
	}

	if (is_not_found_error(info.err)) return ok(null)
	return info
}
