# ags2-shell

[![NixOS](https://img.shields.io/badge/NixOS-Flake-blue?logo=nixos)](https://nixos.org)
[![Hyprland](https://img.shields.io/badge/Hyprland-Desktop_Shell-58e1ff?logo=wayland)](https://hyprland.org)
[![AGS](https://img.shields.io/badge/AGS-v3%2FAstal-green)](https://github.com/Aylur/ags)
[![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC_BY--NC_4.0-lightgrey.svg)](LICENSE)

A GTK4 desktop shell for Hyprland, built with AGS v3 and Astal.

![Demonstration](assets/thumbnail.png)

## Features

- Launcher, favorites, taskbar, workspace overview, and dock
- Per-monitor desktop icons, drag-and-drop, file operations, and trash
- Notifications, system tray, media controls, and color picker
- Network, Bluetooth, audio, battery, brightness, display mirroring, and power profiles
- Screenshots, recordings, and per-monitor wallpapers
- Configurable layout, scale, fonts, colors, and wallpaper-generated themes

## Requirements

- AGS v3, Astal, GTK4, and GTK4 Layer Shell
- Hyprland 0.56+ using `hyprland.lua`, not legacy `hyprland.conf`
- A user D-Bus session and writable dconf/GSettings state
- No competing notification daemon

The Nix package supports `x86_64-linux` and `aarch64-linux` and includes runtime dependencies. Keep the AGS CLI installed for window toggles and requests.

### Feature Services

| Feature            | Requirement                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| Network            | NetworkManager                                                                                          |
| Audio              | PipeWire and WirePlumber                                                                                |
| Bluetooth          | BlueZ and a supported adapter                                                                           |
| Battery            | UPower                                                                                                  |
| Power profiles     | power-profiles-daemon or supported ASUS services                                                        |
| Power menu         | systemd; Hyprland for logout                                                                            |
| Brightness         | `brightnessctl` for backlights; `ddcutil` and DDC/CI for external monitors                              |
| Media              | An MPRIS-capable player                                                                                 |
| ASUS controls      | `asusctl`; optionally `supergfxctl` and `rog-control-center`                                            |
| Settings shortcuts | `gnome-control-center`; `gsd-rfkill` for its Bluetooth panel                                            |
| tmux accent        | `tmux` and [accent configuration](#tmux-accent-does-not-sync)                                           |
| Wine/Proton tray   | `xembedsniproxy` from `plasma-workspace`; see [setup](#wine-or-proton-tray-icons-open-as-small-windows) |

Unavailable optional services disable only their corresponding controls.

## NixOS Installation

### 1. Add The Flake Inputs

Share inputs so the shell and AGS CLI use compatible versions:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

    home-manager = {
      url = "github:nix-community/home-manager/master";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    ags = {
      url = "github:Aylur/ags";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    ags2-shell = {
      url = "github:TheWolfStreet/ags2-shell";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.ags.follows = "ags";
    };
  };
}
```

### 2. Install And Start The Shell

Add the shell, matching AGS CLI, and user service to Home Manager:

```nix
{
  inputs,
  pkgs,
  ...
}: let
  system = pkgs.stdenv.hostPlatform.system;
  ags = inputs.ags.packages.${system}.default;
  shell = inputs.ags2-shell.packages.${system}.default;
in {
  home.packages = [ags shell];

  systemd.user.services.ags = {
    Unit = {
      Description = "AGS desktop shell";
      Documentation = ["https://github.com/TheWolfStreet/ags2-shell"];
      After = ["graphical-session-pre.target"];
      PartOf = ["graphical-session.target"];
    };
    Service = {
      ExecStart = "${shell}/bin/ags2-shell";
      ExecStop = ''${pkgs.bash}/bin/bash -c 'if test -n "$$MAINPID"; then ${ags}/bin/ags request --instance ags2-shell quit && exec ${pkgs.coreutils}/bin/tail --pid="$$MAINPID" -f /dev/null; fi' '';
      TimeoutStopSec = "10s";
      KillMode = "mixed";
      Restart = "on-failure";
    };
    Install.WantedBy = ["graphical-session.target"];
  };
}
```

Enable Hyprland and the GTK portal backend in NixOS for file dialogs and application color-scheme support:

```nix
{pkgs, ...}: {
  programs.hyprland.enable = true;
  xdg.portal.extraPortals = [pkgs.xdg-desktop-portal-gtk];
}
```

When Home Manager also configures Hyprland, set `wayland.windowManager.hyprland.portalPackage = null` to avoid conflicting portal configurations.

Rebuild, then check the service:

```bash
systemctl --user status ags.service
journalctl --user -u ags.service -b
```

### 3. Add Hyprland Bindings

Example Home Manager bindings and blur settings:

```nix
wayland.windowManager.hyprland = {
  configType = "lua";
  settings = {
    bind = let
      exec = command: lib.generators.mkLuaInline "hl.dsp.exec_cmd(${lib.generators.toLua {} command})";
      toggle = window: exec "ags toggle --instance ags2-shell ${window}";
      request = action: exec "ags request --instance ags2-shell ${action}";
    in
      map (bind: {_args = bind;}) [
        ["CTRL + ALT + Delete" (exec "systemctl --user restart ags.service")]
        ["SUPER + R" (toggle "launcher")]
        ["SUPER + Tab" (toggle "overview")]
        ["SUPER + SHIFT + R" (toggle "quicksettings")]
        ["XF86PowerOff" (request "shutdown")]
        ["SUPER + Print" (request "record-area")]
        ["SUPER + SHIFT + Print" (request "record")]
        ["Print" (request "screenshot-area")]
        ["SHIFT + Print" (request "screenshot")]
      ];

    layer_rule = {
      match.namespace = "gtk4-layer-shell";
      blur = true;
      blur_popups = true;
      ignore_alpha = 0.29;
      no_anim = true;
    };
  };
};
```

## Controls

```bash
ags toggle --instance ags2-shell <window>
```

| Window            | Purpose                                      |
| ----------------- | -------------------------------------------- |
| `launcher`        | Application search and favorites             |
| `overview`        | Workspaces and clients                       |
| `quicksettings`   | Device controls and the Settings entry point |
| `datemenu`        | Calendar and notification history            |
| `powermenu`       | Session and power actions                    |
| `settings-dialog` | Shell settings                               |

```bash
ags request --instance ags2-shell <request>
```

| Request                   | Behavior                                                         |
| ------------------------- | ---------------------------------------------------------------- |
| `launcher-search <query>` | Open the launcher with a search query                            |
| `shutdown`                | Open shutdown confirmation                                       |
| `record`                  | Start or stop focused-monitor recording                          |
| `record-area`             | Select an area and start recording, or stop the active recording |
| `screenshot`              | Capture the focused monitor                                      |
| `screenshot-area`         | Select and capture an area                                       |
| `quit`                    | Save settings, stop recording, and exit                          |

Repeat a recording request to stop it. Screenshots are saved as PNG and copied to the clipboard; recordings are saved as MKV.

## Other Linux Distributions

Native installations need AGS v3, Sass, GTK4 Layer Shell, GVfs, libportal-gtk4, and Astal's IO, Astal4, Apps, Battery, Bluetooth, Hyprland, MPRIS, Network, Notifd, PowerProfiles, Tray, and WirePlumber libraries. See the [AGS](https://aylur.github.io/ags/guide/install.html) and [Astal](https://aylur.github.io/astal/guide/installation) installation guides.

### Arch Linux Setup

#### 1. Install Packages

Install the build tools, runtime commands, services, and fallback fonts:

```bash
sudo pacman -Syu --needed \
  base-devel git dart-sass bluez bluez-utils brightnessctl curl dconf ddcutil \
  gjs glib2 gsettings-desktop-schemas gtk4 gtk4-layer-shell gvfs \
  hyprland hyprpolkitagent polkit gnome-control-center gnome-settings-daemon \
  grim hyprpicker libheif libportal libportal-gtk4 libwebp-utils pavucontrol \
  networkmanager pipewire pipewire-audio pipewire-pulse wireplumber \
  upower power-profiles-daemon procps-ng slurp swappy tmux \
  wf-recorder wl-clipboard xdg-utils xdg-desktop-portal \
  xdg-desktop-portal-hyprland xdg-desktop-portal-gtk \
  noto-fonts ttf-nerd-fonts-symbols adwaita-icon-theme
```

`pipewire-pulse` replaces PulseAudio; resolve audio-stack conflicts before continuing. Do not run WirePlumber alongside another PipeWire session manager, or power-profiles-daemon alongside a conflicting power manager such as TLP.

Install a file manager and image/video viewers for file and capture actions. For example:

```bash
sudo pacman -S --needed nautilus loupe mpv
xdg-mime default org.gnome.Nautilus.desktop inode/directory
xdg-mime default org.gnome.Loupe.desktop image/png image/jpeg image/webp
xdg-mime default mpv.desktop video/x-matroska
```

#### 2. Install The Shell And Control Client

**Temporary dependency fix:** `appmenu-glib-translator-git` currently generates incorrect header paths, blocking Astal's tray build. Apply the included patch until upstream fixes it; dependency updates may require reapplying it.

```bash
git clone https://github.com/TheWolfStreet/ags2-shell
git clone https://aur.archlinux.org/appmenu-glib-translator-git.git
cd appmenu-glib-translator-git
cp ../ags2-shell/patches/appmenu-glib-translator-headers.patch .
cat >> PKGBUILD <<'EOF'

source+=('appmenu-glib-translator-headers.patch')
prepare() {
  patch -d "$srcdir/vala-panel-appmenu" -p1 < "$srcdir/appmenu-glib-translator-headers.patch"
}
EOF
makepkg -g >> PKGBUILD
makepkg -sif
cd ..
```

If you do not have an AUR helper, build `yay` as your normal user:

```bash
git clone https://aur.archlinux.org/yay.git
cd yay
makepkg -si
cd ..
```

```bash
yay -S --needed aylurs-gtk-shell-git \
  libastal-apps-git libastal-battery-git libastal-bluetooth-git \
  libastal-hyprland-git libastal-mpris-git libastal-network-git \
  libastal-notifd-git libastal-powerprofiles-git libastal-tray-git \
  libastal-wireplumber-git
cd ags2-shell
./scripts/install-native.sh
```

Add `export PATH="$HOME/.local/bin:$PATH"` to your login profile so Hyprland can find the installed shell.

#### 3. Start Services And Configure The Session

Migrate any existing network manager to NetworkManager before enabling it:

```bash
sudo systemctl enable --now NetworkManager.service bluetooth.service
sudo systemctl start upower.service power-profiles-daemon.service polkit-agent-helper.socket
systemctl --user enable --now pipewire.socket pipewire-pulse.socket wireplumber.service
```

UPower and power-profiles-daemon activate on demand. The polkit helper socket needs starting after first installation without a reboot.

Add these commands to the `hyprland.start` hook in `~/.config/hypr/hyprland.lua`:

```lua
hl.on("hyprland.start", function()
  hl.exec_cmd("dbus-update-activation-environment --systemd WAYLAND_DISPLAY DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_ID HYPRLAND_INSTANCE_SIGNATURE PATH && systemctl --user start hyprpolkitagent.service")
  hl.exec_cmd("/usr/lib/gsd-rfkill")
  hl.exec_cmd("ags2-shell")
end)
```

Run only one polkit agent. Remove autostarts for other notification daemons and wallpaper setters; the shell supplies both.

Keep `XDG_CURRENT_DESKTOP=Hyprland`. Create or merge `~/.config/xdg-desktop-portal/hyprland-portals.conf`:

```ini
[preferred]
default=hyprland;gtk
org.freedesktop.impl.portal.FileChooser=gtk
org.freedesktop.impl.portal.Settings=gtk
```

Log out and back in to apply the session environment. Add Lua bindings using the [control commands](#controls), for example:

```lua
hl.bind("SUPER + R", hl.dsp.exec_cmd("ags toggle --instance ags2-shell launcher"))
```

#### 4. Enable Hardware-Specific Features

On a normal Arch desktop session, brightness controls need no extra groups or sudoers rules. Reboot after installing the packages, then log into Hyprland locally so device permissions apply.

- **Internal brightness:** `brightnessctl --class=backlight info` must find your panel, and brightness changes must work without `sudo`. Arch uses logind permissions from an active local login session.
- **External brightness:** enable DDC/CI in the monitor's menu. The ddcutil package loads `i2c-dev` at boot and grants the active local user device access through its udev `uaccess` rule. Without rebooting, run `sudo modprobe i2c-dev`. Check `ddcutil detect` and `ddcutil getvcp 10` without `sudo`; see [permissions](https://www.ddcutil.com/i2c_permissions/) if access fails.
- **ASUS:** follow the [ASUS Linux Arch guide](https://asus-linux.org/guides/arch-guide/) for `asusctl`, `asusd`, and `rog-control-center`. GPU-mode detection also needs `supergfxctl` and `supergfxd.service`.
- **Wine/Proton tray:** install `plasma-workspace` and follow [tray setup](#wine-or-proton-tray-icons-open-as-small-windows).

Check services with `nmcli general status`, `wpctl status`, `upower -e`, and `powerprofilesctl list`. With a Bluetooth adapter, `timeout 5 bluetoothctl show` should report its controller. Hardware-specific controls require supported devices. `ags list` should show `ags2-shell`.

### Build And Install

For other distributions, install the native dependencies above, then:

```bash
git clone https://github.com/TheWolfStreet/ags2-shell
cd ags2-shell
./scripts/install-native.sh
```

The default prefix is `~/.local`; override it with `PREFIX`. Add its `bin` directory to your login `PATH`, then autostart the shell:

```lua
hl.on("hyprland.start", function()
  hl.exec_cmd("ags2-shell")
end)
```

## Appearance And Wallpapers

Choose fonts, scale, colors, and light/dark mode in **Settings > Appearance**. Install unmodified SF Pro Display with separate Nerd Symbols fallback for the default look, or choose another installed font such as **Noto Sans 11**. Other applications' GTK, icon, and cursor themes remain under your desktop configuration's control.

Choose a wallpaper in Settings and enable **Generate from Wallpaper** to match the shell's colors to it. PNG, JPEG, WebP, and HEIC are supported. No separate wallpaper daemon is needed.

Light/dark mode is shared with portal-aware applications. Accent sync to tmux is optional.

## Configuration And State

Settings are saved automatically. Cache files live under `$XDG_CACHE_HOME/ags2-shell`, defaulting to `~/.cache/ags2-shell`:

| State                | File                  |
| -------------------- | --------------------- |
| Settings             | `options.json`        |
| Desktop icon layout  | `desktop-layout.json` |
| Color-picker history | `colors.json`         |

Stop the shell before deleting `options.json` to restore defaults on the next start. Wallpaper is stored at `~/.config/background`, screenshots in `~/Pictures/Screenshots/`, and recordings in `~/Videos/Screencasting/`.

## Development

From a checkout, stop any running shell instance before starting development. For the NixOS service:

```bash
systemctl --user stop ags.service
nix develop -c ./dev.sh
systemctl --user start ags.service
```

`./dev.sh --build-once` builds without launching. Verify the package, formatting, shell lint, typecheck, and tests with:

```bash
nix build
nix flake check
```

Use `path:.` in those flake commands to include untracked files. Inside `nix develop`, run `npm run types` before `npm run typecheck` or `npm test`; AGS manages dependencies, so do not run `npm install`. Format changes with `npm run format`.

## Troubleshooting

### Service Does Not Start

```bash
systemctl --user status ags.service
journalctl --user -u ags.service -b
ags list
```

Check `WAYLAND_DISPLAY`, `HYPRLAND_INSTANCE_SIGNATURE`, and the session `PATH`. For Flatpak app discovery, include its user and system `exports/share` directories in `XDG_DATA_DIRS`. For direct autostart, run `ags2-shell` in a terminal to see errors.

### The Shell Freezes When Hyprland's Event Socket Closes

AstalHyprland can spin on a closed event socket and freeze the shell. The Nix package includes the [reconnect fix](patches/astal-hyprland-reconnect.patch); native users can add it to their AstalHyprland package build. A frozen shell may not answer `quit`; stop its processes and restart it.

### Flatpak Applications Ignore The Color Scheme

Install the Hyprland and GTK portal backends, then restart them:

```bash
systemctl --user restart xdg-desktop-portal.service
systemctl --user restart xdg-desktop-portal-gtk.service
```

Reopen affected applications after the restart.

### Notifications Are Unavailable

Disable any other notification daemon before starting ags2-shell.

### Brightness Controls Are Missing

Check `brightnessctl --class=backlight info` and `ddcutil detect` without `sudo`. See [hardware setup](#4-enable-hardware-specific-features) for permissions.

### Wine Or Proton Tray Icons Open As Small Windows

Run `xembedsniproxy` from `plasma-workspace` and hide its helper window. Home Manager example:

```nix
systemd.user.services.xembedsniproxy = {
  Unit = {
    Description = "XEmbed to StatusNotifierItem tray bridge";
    After = ["graphical-session.target"];
    PartOf = ["graphical-session.target"];
  };
  Service = {
    ExecStart = "${pkgs.kdePackages.plasma-workspace}/bin/xembedsniproxy";
    Restart = "on-failure";
    RestartSec = 2;
  };
  Install.WantedBy = ["graphical-session.target"];
};

wayland.windowManager.hyprland.settings.window_rule = [
  {
    name = "xembedsniproxy";
    match.class = "^(xembedsniproxy)$";
    workspace = "special:tray silent";
    opacity = "0.0 0.0";
    size = "1 1";
    no_anim = true;
    no_initial_focus = true;
    no_focus = true;
  }
];
```

Restart affected Wine applications if empty tray windows remain after restarting the bridge.

### tmux Accent Does Not Sync

Reference the shell's accent options in `~/.tmux.conf`:

```tmux
set -g mode-style "bg=#{@main_accent},fg=#{@main_accent_fg}"
```

The shell and tmux must share `TMUX_TMPDIR`. With Home Manager's secure socket default, export it to the user service:

```nix
systemd.user.sessionVariables.TMUX_TMPDIR = "\${XDG_RUNTIME_DIR}";
```

## Acknowledgments

ags2-shell is an independent GTK4/Astal evolution of [Aylur's original AGS v1 shell](https://github.com/Aylur/dotfiles/tree/18b83b2d2c6ef2b9045edefe49a66959f93b358a). It retains that project's foundation while adding features such as a dock, desktop icons and file operations, multi-monitor wallpaper management, expanded settings, and standalone Nix packaging.

Thanks to [Aylur](https://github.com/Aylur) for AGS, Astal, and the original shell design. See [Marble Shell](https://marble-shell.pages.dev) for Aylur's current shell project.

## License

[CC BY-NC 4.0](LICENSE)
