import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import { create_jsx, gnim, mount, nodes } from "../helpers.ts"

function option(initial, editor: string) {
	const [value, set] = gnim.createState(initial)
	const changes: unknown[] = []
	return Object.assign(value, {
		changes,
		editor: () => editor,
		set: (next) => {
			changes.push(next)
			set(next)
		},
		reset: () => set(initial),
	})
}

const choices: { anchor: unknown; on_pick: (name: string) => void }[] = []

const { Setter } = await load_module("widget/Settings/components/Setter.tsx", {
	ags: gnim,
	"ags/gtk4": {
		Gdk: { RGBA: class {} },
		Gtk: {
			Align: { CENTER: 3 },
			FontLevel: { FONT: 2 },
			CustomFilter: class {
				set_filter_func() {}
			},
			ColorDialog: class {},
			FontDialog: class {
				set_filter() {}
			},
		},
	},
	"ags/gtk4/jsx-runtime": create_jsx(),
	"gi://GObject": { default: {} },
	"gi://Pango": {
		default: {
			FontDescription: {},
			FontFamily: class {},
			FontFace: class {},
			SCALE: 1024,
			EllipsizeMode: { END: 3 },
		},
	},

	"$lib/gtk": {
		is_dialog_dismissed: () => false,
		read_value: (value) => (value instanceof gnim.Accessor ? value() : value),
	},
	"widget/shared/icon_picker_dialog": {
		choose_icon: (anchor, on_pick) => choices.push({ anchor, on_pick }),
	},
})

test("an enum without choices reads Unavailable and is insensitive", () => {
	const [rates, set_rates] = gnim.createState([])
	const rate = option(120, "number")
	const { tree: setter, dispose } = mount(() =>
		Setter({ opt: rate, choices: rates }),
	)
	assert.equal(setter.props.class, "enum-setter")
	assert.equal(setter.sensitive, false)
	assert.equal(nodes(setter, "label")[0].label, "Unavailable")

	set_rates([60, 144])
	assert.equal(setter.sensitive, true)
	assert.equal(nodes(setter, "label")[0].label, "120")

	nodes(setter, "button")[1].props.onClicked()
	assert.deepEqual(rate.changes, [60])
	dispose()
})

test("an icon option shows only its icon, names it in the tooltip and picks through the chooser", () => {
	const icon = option("nix-snowflake", "icon")
	const { tree: setter, dispose } = mount(() => Setter({ opt: icon }))
	assert.equal(setter.type, "button")
	assert.equal(nodes(setter, "label").length, 0)
	assert.equal(nodes(setter, "image")[0].iconName, "nix-snowflake")
	assert.equal(setter.tooltipText, "nix-snowflake")

	setter.props.onClicked(setter)
	assert.equal(choices.length, 1)
	assert.equal(choices[0].anchor, setter)
	assert.deepEqual(icon.changes, [])

	choices[0].on_pick("folder")
	assert.deepEqual(icon.changes, ["folder"])
	assert.equal(nodes(setter, "image")[0].iconName, "folder")
	assert.equal(setter.tooltipText, "folder")

	icon.reset()
	assert.equal(nodes(setter, "image")[0].iconName, "nix-snowflake")

	icon.set("")
	assert.equal(setter.tooltipText, "Choose icon")

	icon.set("/home/user/Pictures/picture.png")
	assert.equal(setter.tooltipText, "picture.png")
	dispose()
	icon.set("other-icon")
	assert.equal(setter.tooltipText, "picture.png")
})

test("a rejected string edit restores the stored text", () => {
	const opt = option("original", "string")
	opt.set = () => ({ ok: false })
	const { tree: setter, dispose } = mount(() => Setter({ opt }))
	let text = "invalid"
	setter.props.onNotifyText({
		get_text: () => text,
		set_text: (value) => {
			text = value
		},
	})
	assert.equal(text, "original")
	dispose()
})
