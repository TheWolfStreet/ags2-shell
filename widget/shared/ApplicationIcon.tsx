import { createMemo, With } from "ags"
import { Gdk, Gtk } from "ags/gtk4"

import icons from "$lib/icons"
import { create_texture_accessor, decode_size } from "$lib/textures"
import { type maybe_accessor, read_value } from "$lib/gtk"

function IconContent({ icon, size }: { icon: string; size: number }) {
	if (icon.includes("/")) {
		const texture = create_texture_accessor(icon, decode_size(size))
		const loaded = texture.as((value) => value !== null)
		return (
			<box halign={Gtk.Align.CENTER} valign={Gtk.Align.CENTER}>
				<Gtk.Picture
					visible={loaded}
					paintable={texture.as((value) => value as Gdk.Paintable)}
					widthRequest={size}
					heightRequest={size}
					contentFit={Gtk.ContentFit.CONTAIN}
					canShrink
				/>
				<image
					visible={loaded.as((value) => !value)}
					iconName={icons.fallback.unknown_app}
					pixelSize={size}
					widthRequest={size}
					heightRequest={size}
				/>
			</box>
		)
	}
	return (
		<image
			halign={Gtk.Align.CENTER}
			valign={Gtk.Align.CENTER}
			visible={Boolean(icon)}
			iconName={icon}
			pixelSize={size}
			widthRequest={size}
			heightRequest={size}
			useFallback
		/>
	)
}

export function ApplicationIcon({
	icon,
	size,
}: {
	icon: maybe_accessor<string>
	size: maybe_accessor<number>
}) {
	const values = createMemo(
		() => ({
			icon: read_value(icon) ?? "",
			size: read_value(size),
		}),
		{ equals: (a, b) => a.icon === b.icon && a.size === b.size },
	)
	return (
		<box
			class="application-icon"
			halign={Gtk.Align.CENTER}
			valign={Gtk.Align.CENTER}
			widthRequest={values.as((value) => value.size)}
			heightRequest={values.as((value) => value.size)}
		>
			<With value={values}>
				{(value) => <IconContent icon={value.icon} size={value.size} />}
			</With>
		</box>
	)
}
