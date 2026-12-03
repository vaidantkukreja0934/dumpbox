# Desktop client installation

The DumpBox client is a separate desktop app that connects to an **existing**
DumpBox server. Installing it does not install or start a server, does not
require Docker, and does not change your server.

## Primary format: AppImage (Linux, x86_64)

`dumpbox-1.1.2-x86_64.AppImage` is the recommended desktop download. It is a
single file you can run on most Linux distributions — Linux Mint, Ubuntu,
Pop!_OS, Fedora, openSUSE and others — without installing it. It is built from
the included Tauri/native client source; see
[Client provenance](reference/CLIENT-PROVENANCE.md).

1. Download `dumpbox-1.1.2-x86_64.AppImage` and verify it against
   `SHA256SUMS` on the same computer:

   ```sh
   sha256sum -c SHA256SUMS
   ```

2. Make it executable and run it:

   ```sh
   chmod +x dumpbox-1.1.2-x86_64.AppImage
   ./dumpbox-1.1.2-x86_64.AppImage
   ```

   You can also double-click it in your file manager if your desktop permits
   launching executables. If your system blocks it, use the command above.

3. **Add DumpBox to your application menu (Linux desktop).** An AppImage is a
   single downloaded file; by itself it does not register in the Linux
   application menu. Optional integration helpers live in the source tree under
   `deploy/desktop/`; they are not separate release assets. From a source
   checkout, run:

   ```sh
   ./deploy/desktop/integrate-desktop.sh /absolute/path/to/dumpbox-1.1.2-x86_64.AppImage
   ```

   DumpBox should then appear in your desktop's application menu under the name
   `dumpbox` (lowercase). Integration was observed with Linux Mint 22.3/Cinnamon
   on a release candidate; the generated launcher carries `Name=dumpbox` and
   `StartupWMClass=dumpbox`. You can launch it there even after you close the
   terminal. Running the script again safely replaces the launcher; it never
   creates duplicates. To remove just the menu entry later:

   ```sh
   ./deploy/desktop/unintegrate-desktop.sh
   ```

   This removes only the launcher and menu icon — the AppImage file, your
   server address and your files are untouched. If you prefer not to add a
   launcher, you can simply keep running the AppImage from its folder.

4. On first launch, enter the address of your server:
   - If the client is on the **same machine** as the server, use the loopback
     address the installer printed (e.g. `http://127.0.0.1:3070/dumpbox/`).
   - If the client is on **another device**, use your HTTPS address (e.g.
     `https://files.example.com/dumpbox`), set up as described in
     [Remote access](REMOTE-ACCESS.md). There is no plain-HTTP LAN address in
     the supported bundle — do not enter a `192.168.x.x` address.

   Then sign in with an account created on the server. See
   [First run & connecting](FIRST-RUN.md).

### AppImage runtime requirements and limits

- Needs a 64-bit Linux desktop (x86_64) with WebKitGTK 4.1 and GTK 3 available.
  The AppImage bundles the application and web assets, but **system web engine
  libraries are not fully bundled**. On minimal or very old distributions you
  may need to install `libwebkit2gtk-4.1-0` and your distro's GTK 3 package
  first. This is the main genuine compatibility limit.
- On some systems (for example Fedora with certain sandbox setups) an AppImage
  must be run with `--appimage-extract-and-run` if FUSE is unavailable.
- FUSE (`libfuse2`) is needed to mount the AppImage directly; most desktops have
  it. Without it, use `--appimage-extract-and-run`.
- The AppImage needs WebKitGTK 4.1 and GTK 3 on the target system. The
  AppImage is the published primary client format; no clean-host launch claim
  is made beyond the available Linux environment. See
  [Platform support](PLATFORM-SUPPORT.md).

## Additional format: Debian package (`.deb`)

A Debian-family package, `dumpbox-client_1.1.2_amd64.deb`, is also built from
the included source. It is an **additional** package for people who prefer a
system-integrated install; the AppImage is the primary deliverable.

```sh
sudo apt install ./dumpbox-client_1.1.2_amd64.deb
```

After installation, the application menu entry is named `dumpbox` (lowercase).
Confirm it with:

```sh
dpkg -s dumpbox-client | grep '^Version'
grep '^Name=' /usr/share/applications/dumpbox-client.desktop
```

`Name=dumpbox` should be printed. The `StartupWMClass` is `dumpbox` and the
icon is the official black-and-white cube (`Icon=dumpbox`).

Using `./` makes apt resolve local dependencies. It declares WebKitGTK 4.1 and
GTK 3 as dependencies; on newer Debian/Ubuntu the GTK 3 package is named
`libgtk-3-0t64`, observed locally to provide the `libgtk-3-0` library the
package declares. This is not guaranteed on every distribution — check the
package names for your system if installation reports a missing dependency. See
[Client provenance](reference/CLIENT-PROVENANCE.md) for the recorded build and
package evidence.

## Formats not built

RPM, Flatpak and Arch packages are **not included in 1.1.2**. Do not install a
DumpBox RPM, Flatpak or Arch package from an unverified source. See
[Downloads](DOWNLOADS.md) and [Platform support](PLATFORM-SUPPORT.md).

## Browser instead of a desktop app

You do not need the client at all. Open your server's address in any modern
browser at `/dumpbox/` and sign in. The same files and features are available;
on a phone or tablet this is the supported way. See
[Browser & mobile access](BROWSER-AND-MOBILE.md).

## Updating the client

Download the new AppImage (or package) and replace the old file. Your server
address and login are kept in your user settings, not in the app file. There is
no automatic updater yet; see [Updates & rollback](UPDATES-AND-ROLLBACK.md).

To roll back to a previous desktop version, reinstall the earlier `.deb`
(`sudo apt install ./dumpbox-client_<old>_amd64.deb`) or restore the previous
AppImage; your settings and connection data are preserved. The 1.1.0 Debian
package remains published on the v1.1.0 release.

## Uninstalling the client

For the AppImage, remove its menu launcher with
`./deploy/desktop/unintegrate-desktop.sh` from a source checkout (if you added
one), then delete the downloaded file. For the Debian package:

```sh
sudo apt remove dumpbox-client
```

This removes only the desktop app. It does not touch your server, your files or
your account.
