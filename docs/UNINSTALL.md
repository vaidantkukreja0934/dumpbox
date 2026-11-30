# Uninstallation

## Remove the desktop client

```sh
sudo apt remove dumpbox-client
```

This removes only the app from your computer. It does not touch the server or
your files. Your saved server address and session may remain in your user
settings; delete them from your application settings folder if you want a clean
slate.

## Remove the server (without losing your files)

From the server bundle folder:

```sh
./uninstall.sh
```

This removes the containers and, if you choose, the local configuration and
image. `./uninstall.sh --delete-config` deletes `.env` permanently, including
the generated session secret; no `.env.uninstalled` copy is left behind. Make a
private backup first if you need that secret. **Your data and storage
directories are deliberately kept.** The script never deletes your files. If
you want to delete them, do so yourself, explicitly, after making any backup
you still need.

## Removing your data permanently

If you really want to erase everything:

1. Make absolutely sure you have any backups you want to keep.
2. Stop the server (`./status.sh stop`).
3. Delete the two directories you chose at install time (the data directory and
   the storage directory), plus any backup archives you no longer need.

There is no "factory reset" button. This is intentional: dumpbox never deletes
user data on its own.

## After uninstalling

The host is left as it was: no firewall changes, no host packages installed by
dumpbox, no Samba service started by dumpbox. Any reverse proxy or VPN you set
up for remote access remains your responsibility to remove.
