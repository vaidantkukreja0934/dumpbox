# Remote access: other devices, HTTPS and VPN

The supported server bundle listens **only on the machine's loopback address**
(`127.0.0.1`). This is deliberate: it keeps first-run setup and login restricted
to a genuine local browser, which is an important security check. Do not change
the host to `0.0.0.0` or publish a plain HTTP port to your LAN.

You have two supported ways to reach dumpbox from other devices. Both require
setup on your own host; dumpbox does not configure them for you.

## Option A — HTTPS reverse proxy (browsers and WebDAV)

1. Install a TLS reverse proxy such as Caddy, nginx or Traefik on the server or
   another machine you control. Point it at `http://127.0.0.1:3070` (use the
   port printed by the installer).
2. Configure a real hostname and a valid TLS certificate (Caddy can obtain one
   automatically).
3. Set these variables in the server's `.env` and restart with `./status.sh
   restart`:

   ```sh
   DUMPBOX_COOKIE_SECURE=1
   DUMPBOX_TRUST_PROXY=<your proxy's network, e.g. 127.0.0.1/32>
   DUMPBOX_CANONICAL_ORIGIN=https://files.example.com
   ```

   The first makes browser cookies Secure; the second lets dumpbox honour the
   forwarded-protocol header; the third tells it its public address. See
   [Configuration](CONFIGURATION.md).
4. Open `https://files.example.com/dumpbox/` from your other devices. WebDAV
   clients should use an HTTPS URL and a **device token** (see
   [WebDAV](WEBDAV.md)), never your login password.

**Never publish raw HTTP to the internet or to an untrusted LAN.** dumpbox
rejects insecure remote requests for security reasons.

## Option B — VPN (private network access)

Install a VPN such as Tailscale/WireGuard on the server and on each client
device. Connect the devices to the same private network, then open the server's
VPN address with the `/dumpbox/` path. Because the traffic is already encrypted
by the VPN, the browser request still needs a valid origin; follow the trusted
proxy / canonical origin guidance in [Server distribution](SERVER-DISTRIBUTION.md)
if you route through a proxy.

## First-run setup on a headless server

Initial account creation is restricted to a loopback browser. Before exposing
the server through a proxy or VPN, complete setup by opening
`http://127.0.0.1:3070/dumpbox/` on the server machine itself, or through an SSH
tunnel as described in [Browser and mobile access](BROWSER-AND-MOBILE.md). Do not
enable `DUMPBOX_ALLOW_REMOTE_SETUP=1` to skip this.

## What is not supported

- Changing the Compose bind address to `0.0.0.0` to serve plain HTTP on the LAN.
- Exposing the raw HTTP port to the internet.
- Using Docker bridge `ports: 3070:3070` with the generic bundle: the container
  then sees the Docker gateway as the client address, and first-run setup and
  login are correctly rejected. Use host networking or a TLS proxy.
- Claiming that the UmbrelOS app is tested — it is prepared but not device
  verified. See [UmbrelOS installation](UMBREL-INSTALL.md).
