# Frequently asked questions

### Do I need Docker?

For the **server** on generic Linux, yes — the guided bundle uses Docker
Compose. The **desktop client** does not need Docker and never installs a
server. You can also use the browser instead of the client.

### Can I install the client on several computers?

Yes. The client is just a window onto the server. Install it on as many desktops
as you like and sign in with each user's account.

### Does the client include a copy of the server?

No. The server and client are separate products. The client package contains no
backend, database, Docker Compose file or server installer.

### Can I use dumpbox without installing any app?

Yes. Open the server's `/dumpbox/` address in a browser. That is the primary
interface and the only way to do first-run setup.

### Does it work on Android or a tablet?

Yes, through the browser. Android and tablet browser access has been
checked by the maintainer on a real device. There is no native mobile app.

### Where are my files?

On the storage directory you chose during server installation, organised per
user. See [Storage](STORAGE.md). You do not need to browse that directory
directly — use the web interface.

### Are my files encrypted?

Not by dumpbox. Transport can be encrypted with HTTPS that you configure, but
files, the database and backups are plaintext on disk. See
[Data ownership & encryption limits](DATA-OWNERSHIP-AND-ENCRYPTION.md).

### Can people share files with me without an account?

Yes, through Drop Rooms and Universal Drop. See [Features](FEATURES.md).

### Can I mount dumpbox as a network drive?

Yes, via WebDAV, using a device token and HTTPS. SMB support exists in source
but host Samba setup is your responsibility. See [WebDAV](WEBDAV.md) and
[SMB installation](SMB-INSTALLATION.md).

### Is there an UmbrelOS app?

A template is prepared but not submitted or device-tested. See
[UmbrelOS installation](UMBREL-INSTALL.md).

### How do I update?

See [Updates & rollback](UPDATES-AND-ROLLBACK.md). There is no automatic updater.

### How do I move my data to a new machine?

Back up, install the server on the new machine, then restore the archive. See
[Backup & restore](BACKUP-RESTORE.md).

### What if I forget my password?

An administrator can reset a user password in Server Console → Accounts. There
is no self-service "forgot password" by design (dumpbox sends no email). If the
**owner** password is lost and there is no other administrator, restore a
backup as described in [Backup and restore](BACKUP-RESTORE.md).

### Is my data sent anywhere?

No. dumpbox has no telemetry or cloud component. It talks only to the server
you run.
