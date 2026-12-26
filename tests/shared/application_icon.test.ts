import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import { create_jsx, gnim, mount, nodes } from "../helpers.ts"

async function icon_fixture() {
	const [texture, set_texture] = gnim.createState(null as object | null)
	const requests: [string, number][] = []

	const { ApplicationIcon } = await load_module(
		"widget/shared/ApplicationIcon.tsx",
		{
			ags: gnim,
			"ags/gtk4": {
				Gdk: {},
				Gtk: {
					Align: { CENTER: 3 },
					ContentFit: { CONTAIN: 1 },
					Picture: "picture",
				},
			},
			"ags/gtk4/jsx-runtime": create_jsx(),
			"$lib/textures": {
				decode_size: (size: number) =>
					[32, 64, 128, 256, 512].find((step) => step >= size) ?? 512,
				create_texture_accessor: (path: string, size: number) => {
					requests.push([path, size])
					return texture
				},
			},
			"$lib/gtk": {
				read_value: (value) => (typeof value === "function" ? value() : value),
			},
		},
	)
	return { ApplicationIcon, set_texture, requests }
}

test("an image icon that cannot be decoded shows the generic application icon", async () => {
	const fixture = await icon_fixture()
	const { tree, dispose } = mount(() =>
		fixture.ApplicationIcon({ icon: "/icons/broken.png", size: 48 }),
	)
	const [picture] = nodes(tree, "picture")
	const [fallback] = nodes(tree, "image")
	assert.deepEqual(fixture.requests, [["/icons/broken.png", 64]])
	assert.equal(picture.visible, false)
	assert.equal(fallback.visible, true)
	assert.equal(fallback.props.iconName, "image-missing")

	fixture.set_texture({ texture: "decoded" })
	assert.equal(picture.visible, true)
	assert.equal(fallback.visible, false)
	dispose()
})

test("an application without an Icon key mounts and can gain an icon later", async () => {
	const fixture = await icon_fixture()
	const [icon, set_icon] = gnim.createState(null)
	const { tree, dispose } = mount(() =>
		fixture.ApplicationIcon({ icon, size: 32 }),
	)
	const [image] = nodes(tree, "image")
	assert.equal(image.props.iconName, "")
	assert.equal(image.visible, false)
	assert.equal(tree.widthRequest, 32)

	set_icon("steam")
	assert.equal(nodes(tree, "image")[0].props.iconName, "steam")
	assert.deepEqual(fixture.requests, [])
	dispose()
})

test("a themed icon name renders as an image without loading a file", async () => {
	const fixture = await icon_fixture()
	const { tree, dispose } = mount(() =>
		fixture.ApplicationIcon({ icon: "steam", size: 32 }),
	)
	assert.deepEqual(fixture.requests, [])
	assert.equal(nodes(tree, "picture").length, 0)
	assert.equal(nodes(tree, "image")[0].props.iconName, "steam")
	for (const node of [tree, nodes(tree, "image")[0]]) {
		assert.equal(node.props.halign, 3)
		assert.equal(node.props.valign, 3)
	}
	dispose()
})

test("icon and size changes rebuild content only when the displayed values change", async () => {
	const fixture = await icon_fixture()
	const [icon, set_icon] = gnim.createState("steam")
	const [size, set_size] = gnim.createState(32)
	const { tree, dispose } = mount(() => fixture.ApplicationIcon({ icon, size }))
	const first = nodes(tree, "image")[0]

	set_icon("steam")
	set_size(32)
	assert.equal(nodes(tree, "image")[0], first)
	set_icon("/icons/new.png")
	assert.equal(nodes(tree, "image")[0].props.iconName, "image-missing")
	assert.deepEqual(fixture.requests, [["/icons/new.png", 32]])
	set_size(64)
	assert.equal(tree.widthRequest, 64)
	assert.deepEqual(fixture.requests, [
		["/icons/new.png", 32],
		["/icons/new.png", 64],
	])
	dispose()
})
