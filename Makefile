UUID = dynamic-island@EnzoFB06.github.com
INSTALL_DIR = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
FONT_DIR = $(HOME)/.local/share/fonts/dynamic-island

.PHONY: all install install-fonts uninstall enable disable schemas pack clean install-hooks uninstall-hooks show-hooks install-t3 uninstall-t3

all: schemas

# GSettings schemas must be compiled before the extension can read them.
schemas:
	glib-compile-schemas $(UUID)/schemas

# --remove-destination is not a detail: GSettings keeps gschemas.compiled
# mmap'd for as long as a schema source is alive, and plain cp opens the
# destination with O_TRUNC. Truncating a file GNOME Shell has mapped makes the
# schema read as having no keys at all, and GLib treats a missing key as a
# programming error -- g_error(), which aborts the process. On Wayland the
# compositor *is* the session, so installing over a running shell logged the
# user out. Unlinking first leaves the old inode intact for the mapping that
# still refers to it, and the new file is a new inode nobody has mapped yet.
install: schemas install-fonts
	mkdir -p $(INSTALL_DIR)
	cp -r --remove-destination $(UUID)/. $(INSTALL_DIR)/
	@echo
	@echo "Installed to $(INSTALL_DIR)"
	@echo "GNOME Shell only discovers a new extension at startup:"
	@echo "  Wayland  -> log out and back in"
	@echo "  X11      -> Alt+F2, type 'r', Enter"
	@echo "Then:  gnome-extensions enable $(UUID)"

# St has no @font-face, so the theme's fonts (Oxanium, JetBrains Mono; both
# SIL OFL, see fonts/) are installed for the user. The shell only sees a new
# font after the next login.
install-fonts:
	mkdir -p $(FONT_DIR)
	cp --remove-destination fonts/*.ttf $(FONT_DIR)/
	fc-cache -f $(FONT_DIR) >/dev/null 2>&1 || true

uninstall:
	gnome-extensions disable $(UUID) 2>/dev/null || true
	rm -rf $(INSTALL_DIR)
	rm -rf $(FONT_DIR)
	@echo "Removed $(INSTALL_DIR)"

# The Agents pane needs Claude Code to report what it is doing. These register
# tools/di-agent-hook in ~/.claude/settings.json, merging into whatever is
# already there and backing the file up first. Entirely optional: every other
# pane works without it.
install-hooks:
	./tools/di-install-hooks

uninstall-hooks:
	./tools/di-install-hooks --remove

# T3 Code has no hooks to register, so its agents are reported by a small
# service that reads T3's own state database. Same state files, same island.
install-t3:
	install -Dm755 tools/di-t3-bridge $(HOME)/.local/share/dynamic-island/di-t3-bridge
	install -Dm644 tools/di-t3-bridge.service \
		$(HOME)/.config/systemd/user/di-t3-bridge.service
	systemctl --user daemon-reload
	systemctl --user enable --now di-t3-bridge.service
	@echo "Bridge running; T3's agents will appear in the island."

uninstall-t3:
	-systemctl --user disable --now di-t3-bridge.service
	rm -f $(HOME)/.config/systemd/user/di-t3-bridge.service
	rm -f $(HOME)/.local/share/dynamic-island/di-t3-bridge
	systemctl --user daemon-reload

# Writes nothing -- prints the settings file as it would be written.
show-hooks:
	./tools/di-install-hooks --print

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

# Builds the zip that extensions.gnome.org expects.
pack: schemas
	cd $(UUID) && zip -r ../$(UUID).shell-extension.zip . -x '*.zip'
	@echo "Wrote $(UUID).shell-extension.zip"

clean:
	rm -f $(UUID)/schemas/gschemas.compiled
	rm -f *.shell-extension.zip
