import Gio from "gi://Gio"
import GLib from "gi://GLib"

function check(condition, message) {
	if (!condition) throw new Error(message)
}

function check_promise(value, operation) {
	check(value instanceof Promise, `${operation} did not return a promise`)
}

async function check_gdk_read(prototype, operation) {
	const source = Object.create(prototype)
	const stream = Gio.MemoryInputStream.new()
	source._original_read_async = (_mime_types, _priority, _cancel, callback) => {
		GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			callback(source, stream)
			return GLib.SOURCE_REMOVE
		})
	}
	source.read_finish = (result) => [result, "text/plain"]

	const reading = prototype.read_async.call(
		source,
		["text/plain"],
		GLib.PRIORITY_DEFAULT,
		null,
	)
	check_promise(reading, operation)
	const [actual, mime] = await reading
	check(
		actual === stream && mime === "text/plain",
		`${operation} lost its result`,
	)
}

function remove_tree(entry) {
	if (!entry.query_exists(null)) return
	const info = entry.query_info(
		"standard::type",
		Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
		null,
	)
	if (info.get_file_type() === Gio.FileType.DIRECTORY) {
		const children = entry.enumerate_children(
			"standard::name",
			Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
			null,
		)
		try {
			let child
			while ((child = children.next_file(null)))
				remove_tree(entry.get_child(child.get_name()))
		} finally {
			children.close(null)
		}
	}
	entry.delete(null)
}

const temp_path = GLib.dir_make_tmp("ags2-native-XXXXXX")
const root = Gio.File.new_for_path(temp_path)
const folder = root.get_child("folder")
const file = folder.get_child("sample.txt")

GLib.setenv("HOME", temp_path, true)
GLib.setenv("XDG_RUNTIME_DIR", temp_path, true)
GLib.unsetenv("HYPRLAND_INSTANCE_SIGNATURE")

let failure = null
try {
	const module_source = GLib.getenv("NATIVE_MODULE_SOURCE")
	if (module_source) {
		const path = `${temp_path}/promisify.ts`
		GLib.file_set_contents(path, GLib.base64_decode(module_source))
		await import(`file://${path}`)
	} else {
		await import("../lib/promisify.ts")
	}
	const Gdk = (await import("gi://Gdk?version=4.0")).default
	await check_gdk_read(Gdk.Clipboard.prototype, "Clipboard.read_async")
	await check_gdk_read(Gdk.Drop.prototype, "Drop.read_async")

	const created = folder.make_directory_async(GLib.PRIORITY_DEFAULT, null)
	check_promise(created, "make_directory_async")
	check(await created, "make_directory_async returned false")
	file.replace_contents("abc", null, false, Gio.FileCreateFlags.PRIVATE, null)

	const info_result = file.query_info_async(
		"standard::size",
		Gio.FileQueryInfoFlags.NONE,
		GLib.PRIORITY_DEFAULT,
		null,
	)
	check_promise(info_result, "query_info_async")
	check(
		(await info_result).get_size() === 3,
		"query_info_async returned the wrong file",
	)
	const missing = folder.get_child("missing.txt")
	const trashed = missing.trash_async(GLib.PRIORITY_DEFAULT, null)
	check_promise(trashed, "trash_async")
	let not_found = false
	try {
		await trashed
	} catch (error) {
		not_found = error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND)
	}
	check(not_found, "trash_async did not reject a missing file")
	await new Promise((resolve, reject) => {
		file.query_info_async(
			"standard::size",
			Gio.FileQueryInfoFlags.NONE,
			GLib.PRIORITY_DEFAULT,
			null,
			(source, result) => {
				try {
					check(
						source.query_info_finish(result).get_size() === 3,
						"callback query returned the wrong file",
					)
					resolve()
				} catch (error) {
					reject(error)
				}
			},
		)
	})

	const enumerator_result = folder.enumerate_children_async(
		"standard::name",
		Gio.FileQueryInfoFlags.NONE,
		GLib.PRIORITY_DEFAULT,
		null,
	)
	check_promise(enumerator_result, "enumerate_children_async")
	const enumerator = await enumerator_result
	const batch_result = enumerator.next_files_async(
		10,
		GLib.PRIORITY_DEFAULT,
		null,
	)
	check_promise(batch_result, "next_files_async")
	const batch = await batch_result
	check(
		batch.length === 1 && batch[0].get_name() === "sample.txt",
		"enumeration lost the child",
	)
	check(
		await enumerator.close_async(GLib.PRIORITY_DEFAULT, null),
		"enumerator close failed",
	)

	const stream = file.read(null)
	const bytes_result = stream.read_bytes_async(3, GLib.PRIORITY_DEFAULT, null)
	check_promise(bytes_result, "read_bytes_async")
	check(
		(await bytes_result).get_size() === 3,
		"read_bytes_async returned the wrong contents",
	)
	check(
		await stream.close_async(GLib.PRIORITY_DEFAULT, null),
		"stream close failed",
	)

	const Hyprland = (await import("gi://AstalHyprland")).default
	const hyprland = new Hyprland.Hyprland()
	const message = hyprland.message_async("j/monitors")
	check_promise(message, "Hyprland message_async")
	let deadline = 0
	const timed_out = new Promise((_resolve, reject) => {
		deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
			deadline = 0
			reject(new Error("Hyprland message_async did not settle"))
			return GLib.SOURCE_REMOVE
		})
	})
	let rejected = false
	let response = null
	try {
		response = await Promise.race([message, timed_out])
	} catch (error) {
		if (String(error).includes("did not settle")) throw error
		rejected = true
	} finally {
		if (deadline) GLib.Source.remove(deadline)
	}
	check(
		rejected || response === "",
		`isolated Hyprland request returned ${String(response)}`,
	)

	const removed = file.delete_async(GLib.PRIORITY_DEFAULT, null)
	check_promise(removed, "delete_async")
	check(await removed, "delete_async returned false")
	check(
		await folder.delete_async(GLib.PRIORITY_DEFAULT, null),
		"folder delete failed",
	)
	print("native smoke passed")
} catch (error) {
	failure = error
	throw error
} finally {
	try {
		remove_tree(root)
	} catch (error) {
		if (!failure) throw error
		printerr(`native smoke cleanup failed: ${String(error)}`)
	}
}
