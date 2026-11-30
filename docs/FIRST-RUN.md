# First run: set up your server and add people

## 1. Create the owner account (on the server)

Open the first-run URL printed by the server installer in a browser **on the
server machine**:

```
http://127.0.0.1:3070/dumpbox/
```

Setup is restricted to a loopback browser by default. This stops a stranger who
reaches the server before you do from claiming it. On a headless machine, use an
SSH tunnel as described in [Browser and mobile access](BROWSER-AND-MOBILE.md).
Do not enable `DUMPBOX_ALLOW_REMOTE_SETUP=1` to skip this check.

Choose a strong, unique password. This first account is the **owner** — the
administrator who can manage accounts, quotas and storage.

## 2. Check the storage works

Upload a test file, create a folder, then download the file again. This confirms
the storage directory is writable before you trust it with real data. See
[Features](FEATURES.md).

## 3. Add other people

Registration is **off by default**. As the owner, open the **Server Console**
(the shield icon in the top bar opens Settings → Server Admin) and use **Accounts** to create an account for each
person. Tell them your HTTPS address and their credentials. You can set a
per-account quota there. See [Server Console](ADMIN-CONSOLE.md).

## 4. Connect the desktop client (optional)

The desktop client is optional: it shows the same interface as the browser in
its own window and adds no extra features. Install it only if you prefer a
desktop app to a browser tab. It never starts a server and does not require
Docker. See [Desktop client installation](CLIENT-INSTALL.md).

1. Install the client on your computer and launch it.
2. Enter the server address:
   - same machine as the server: `http://127.0.0.1:3070/dumpbox/`;
   - another device: your HTTPS address from
     [Remote access](REMOTE-ACCESS.md) — there is no supported plain-HTTP LAN
     address.
3. Sign in with the account created above. The client remembers the address and
   session.

If it cannot connect, confirm the server is running with `./status.sh` on the
server machine and check the address. See [Troubleshooting](TROUBLESHOOTING.md).

## 5. Set up remote access (optional)

Local use needs no extra setup. For access from other devices, put a TLS reverse
proxy in front of the server or use a VPN, following
[Remote access](REMOTE-ACCESS.md). Never expose raw HTTP to the internet.

## 6. Make a backup

Once real files are present, set up a backup routine immediately. See
[Backup and restore](BACKUP-RESTORE.md).
