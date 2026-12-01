# Browser and mobile access

You do not need the desktop client. The browser interface is the primary way to
set up and administer dumpbox, and it works on phones and tablets.

## Opening dumpbox in a browser

**On the server machine** (including a headless machine — see below), open the
first-run URL printed by the installer:

```
http://127.0.0.1:3070/dumpbox/
```

**From another device** on your network or over the internet, use the HTTPS
address you configured with a reverse proxy or VPN:

```
https://files.example.com/dumpbox/
```

The server bundle binds only to the machine's loopback address (`127.0.0.1`).
There is **no plain-HTTP LAN address** in the supported bundle. Do not replace
`127.0.0.1` with your machine's `192.168.x.x` address — the service is not
listening there, and dumpbox rejects insecure remote requests even if a proxy
forwards them. Connecting from another device requires HTTPS or a VPN that
you set up; see [Remote access](REMOTE-ACCESS.md). The exact port depends on
what the installer printed.

## Headless servers (no screen)

First-run setup must be completed from a browser on the server machine. On a
machine with no monitor, use one of these approaches:

- SSH local port forwarding from your own computer:

  ```sh
  ssh -L 3070:127.0.0.1:3070 YOU@SERVER
  ```

  Then open `http://127.0.0.1:3070/dumpbox/` on **your** computer. The traffic
  goes through the encrypted SSH tunnel. This is a suggested approach; SSH
  port forwarding itself is not a DumpBox feature and is not part of the
  published acceptance record (v1.0.0).
- Or connect a temporary keyboard/monitor to the server and use its local
  browser.

Do **not** enable `DUMPBOX_ALLOW_REMOTE_SETUP=1` just to skip this step — it
allows anyone who can reach the server to claim it before you do.

## Phones and tablets

Open your HTTPS URL in a modern mobile browser (Chrome, Firefox, Safari) and
sign in. The interface adapts to narrow screens. Android and tablet browser
use was completed and confirmed by the release operator; there is no native
Android app, so the browser is the supported mobile experience.

For WebDAV access from a phone (mounting dumpbox as a network folder), create a
device token in the web interface and use an HTTPS WebDAV URL. See
[WebDAV](WEBDAV.md).

## Remote access rules

- First-run setup is restricted to a loopback browser. Complete it locally or
  through an SSH tunnel before exposing the server.
- Remote **insecure HTTP** is rejected by dumpbox for security. Use HTTPS or a
  VPN when connecting from another device.
- Cookies become `Secure` when the request arrives over HTTPS (or when
  `DUMPBOX_COOKIE_SECURE=1` is set behind a proxy).

## Native client vs browser

The desktop client uses the same API and accounts. If the browser works but the
client does not, the problem is almost always the server address you entered or
network reachability, not a missing feature. See [Troubleshooting](TROUBLESHOOTING.md).
