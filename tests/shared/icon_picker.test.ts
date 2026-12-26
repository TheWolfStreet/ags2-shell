import assert from "node:assert/strict"
import test from "node:test"

import {
	create_jsx,
	emitter,
	gnim,
	make as make_node,
	mount,
	nodes,
	StringObject,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

async function picker_fixture(names: string[]) {
	const scrolls: unknown[] = []
	const candidates: any[] = []
	let next_pending = 0
	let theme_reads = 0
	const theme = emitter({ fields: { get_icon_names: () => names } })

	function host(type, props: Record<string, any> = {}) {
		const tree: Record<string, any> = make_node(type, props)
		const signals = emitter()
		tree.connect = signals.connect
		tree.disconnect = signals.disconnect
		tree.activate = (_grid, position) => signals.emit("activate", position)
		tree.scroll_to = () => scrolls.push(tree.class)
		return tree
	}

	function filter_model(_model, filter) {
		const model: any = emitter({
			fields: {
				filter,
				model: null as { items: string[] } | null,
				pending: 0,
				incremental: false,
				set_incremental(value) {
					this.incremental = value
				},
				set_model(next) {
					this.model = next
					this.pending = next && this.incremental ? next_pending : 0
				},
				get_pending() {
					return this.pending
				},
				get items() {
					if (this.pending) return []
					return (this.model?.items ?? []).filter((name: string) => {
						const text = filter.ignore_case ? name.toLowerCase() : name
						const search = filter.ignore_case
							? filter.search.toLowerCase()
							: filter.search
						return filter.match_mode === 1 && text.includes(search)
					})
				},
				get_n_items() {
					return this.items.length
				},
				complete() {
					this.pending = 0
					model.emit("notify::pending")
				},
			},
		})
		candidates.push(model)
		return model
	}

	const gtk = {
		Align: { CENTER: 3 },
		Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
		PolicyType: { NEVER: 2 },
		ListScrollFlags: { NONE: 0 },
		StringFilterMatchMode: { SUBSTRING: 1 },
		ScrolledWindow: "scrolled",
		GridView: "grid",
		StringObject,
		IconTheme: {
			get_for_display: () => ({
				get_icon_names() {
					theme_reads++
					return theme.get_icon_names()
				},
				connect: theme.connect,
				disconnect: theme.disconnect,
			}),
		},
		StringList: {
			new: (items) => ({
				items: [...items],
				get_n_items() {
					return this.items.length
				},
				splice(start, count, next) {
					this.items.splice(start, count, ...next)
				},
			}),
		},
		PropertyExpression: { new: () => ({}) },
		NoSelection: {
			new: (model) => {
				const selection: any = {
					model,
					set_model: (next) => (selection.model = next),
					get_item: (position) =>
						new StringObject(selection.model.items[position]),
				}
				return selection
			},
		},
		StringFilter: {
			new: () => ({
				ignore_case: false,
				match_mode: 0,
				search: "",
				set_ignore_case(value) {
					this.ignore_case = value
				},
				set_match_mode(value) {
					this.match_mode = value
				},
				set_search(value) {
					this.search = value
				},
			}),
		},
		FilterListModel: { new: filter_model },
		SignalListItemFactory: { new: () => ({ connect() {} }) },
	}
	const jsx = create_jsx(host)

	const { IconPicker } = await load_module("widget/shared/IconPicker.tsx", {
		ags: gnim,
		"ags/gtk4": { Gdk: { Display: { get_default: () => ({}) } }, Gtk: gtk },
		"ags/gtk4/jsx-runtime": jsx,
		"gi://Pango": { default: { EllipsizeMode: { END: 3 } } },

		"widget/shared/Placeholder": {
			Placeholder: (props) => jsx.jsx("placeholder", props),
		},
	})

	const [active, set_active] = gnim.createState(false)
	const picked: string[] = []
	const { tree: root, dispose } = mount(() =>
		IconPicker({ active, on_pick: (name) => picked.push(name) }),
	)
	const entry = nodes(root, "entry")[0]
	const grids = nodes(root, "scrolled")
	const placeholder = nodes(root, "placeholder")[0]
	return {
		root,
		theme_reads: () => theme_reads,
		replace(next: string[]) {
			names = next
			theme.emit("changed")
		},
		entry,
		grid: (index: number) => nodes(grids[index], "grid")[0],
		shown: () => [grids[0].visible, grids[1].visible, placeholder.visible],
		scrolls,
		candidates,
		picked,
		set_active,
		dispose,
		set_pending: (value: number) => (next_pending = value),
	}
}

test("the icon picker resets its search each time it becomes active", async () => {
	const picker = await picker_fixture(["edit-copy", "edit-paste", "folder"])
	assert.equal(picker.root.props.class, "icon-picker selector-content")
	assert.equal(picker.entry.props.placeholderText, "Search icons")
	picker.set_active(true)
	assert.deepEqual(picker.scrolls, ["icon-grid"])

	picker.entry.props.onNotifyText({ text: "edit" })
	assert.deepEqual(picker.shown(), [false, true, false])
	picker.set_active(true)
	assert.equal(picker.entry.text, "edit")

	picker.set_active(false)
	picker.set_active(true)
	assert.equal(picker.entry.text, "")
	assert.deepEqual(picker.shown(), [true, false, false])
})

test("picking an icon reports its name and nothing else", async () => {
	const picker = await picker_fixture(["edit-copy", "edit-paste", "folder"])
	picker.set_active(true)
	const grid = picker.grid(0)
	grid.activate(grid, 2)
	assert.deepEqual(picker.picked, ["folder"])
	assert.equal(picker.entry.text, "")

	picker.entry.props.onNotifyText({ text: "paste" })
	const filtered = picker.grid(1)
	filtered.activate(filtered, 0)
	assert.deepEqual(picker.picked, ["folder", "edit-paste"])
})

test("incremental search waits for pending results and matches regardless of case", async () => {
	const picker = await picker_fixture(["edit-copy", "Folder"])
	picker.set_active(true)
	picker.set_pending(1)
	picker.entry.props.onNotifyText({ text: "fold" })
	const [candidate] = picker.candidates
	assert.deepEqual(picker.shown(), [true, false, false])
	assert.equal(candidate.get_pending(), 1)
	candidate.complete()
	assert.deepEqual(picker.shown(), [false, true, false])
	picker.grid(1).activate(picker.grid(1), 0)
	assert.deepEqual(picker.picked, ["Folder"])
	picker.dispose()
})

test("leaving the picker or disposing it cancels a pending search", async () => {
	const picker = await picker_fixture(["edit-copy", "folder"])
	picker.set_active(true)
	picker.set_pending(1)
	picker.entry.props.onNotifyText({ text: "fold" })
	const [leaving] = picker.candidates
	assert.equal(leaving.listeners.size, 1)
	assert.equal(leaving.get_pending(), 1)

	picker.set_active(false)
	assert.equal(leaving.model, null)
	assert.equal(leaving.listeners.size, 0)
	leaving.complete()
	assert.deepEqual(picker.shown(), [true, false, false])

	picker.set_active(true)
	picker.entry.props.onNotifyText({ text: "edit" })
	const disposed = picker.candidates.at(-1)
	picker.dispose()
	assert.equal(disposed.model, null)
	assert.equal(disposed.listeners.size, 0)
	disposed.complete()
	const scrolls = picker.scrolls.length
	picker.set_active(false)
	picker.set_active(true)
	assert.equal(picker.scrolls.length, scrolls)
})

test("theme changes refresh an active filtered icon picker", async () => {
	const fixture = await picker_fixture(["old"])
	fixture.set_active(true)
	fixture.entry.props.onNotifyText({ text: "new" })
	assert.equal(fixture.shown()[2], true)
	fixture.replace(["new"])
	assert.equal(fixture.shown()[1], true)
})

test("hidden theme changes reload once on reopening and clear the old filter", async () => {
	const fixture = await picker_fixture(["old"])
	fixture.set_active(true)
	fixture.entry.props.onNotifyText({ text: "old" })
	assert.deepEqual(fixture.shown(), [false, true, false])

	fixture.set_active(false)
	const reads = fixture.theme_reads()
	fixture.replace(["intermediate"])
	fixture.replace(["new"])
	assert.equal(fixture.theme_reads(), reads)

	fixture.set_active(true)
	assert.equal(fixture.theme_reads(), reads + 1)
	assert.deepEqual(fixture.shown(), [true, false, false])

	const grid = fixture.grid(0)
	grid.activate(grid, 0)
	assert.deepEqual(fixture.picked, ["new"])
})
