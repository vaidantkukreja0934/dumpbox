# What dumpbox is, and why there are two apps

dumpbox is a private file workspace that you host yourself. You put it on a
computer you control, and it gives you and the people you invite a place to
upload, organise, share and download files. Everything stays on your storage.

## The two parts

dumpbox is deliberately split into two separate apps, because they do two
different jobs:

| | **dumpbox server** | **dumpbox client** |
| --- | --- | --- |
| What it is | The place your files live | A desktop window that talks to a server |
| Where it runs | One central Linux computer, always on | Each person's own computer |
| Installs Docker? | Uses Docker on Linux (or runs as an UmbrelOS app) | No |
| Starts a server? | Yes — it *is* the server | Never |
| Needs to be installed on every device? | No, just one | Yes, on each desktop you want the app on |
| Can be used without the other? | Yes — the browser works on its own | No — it needs an existing server |

Think of the **server** as the filing cabinet in your home and the **client**
as one of several desks that can open it. You only need one filing cabinet, but
you can have as many desks as you like. You can also open the cabinet directly
in a web browser, without installing a desktop app at all.

The browser experience is the primary way to set up and administer dumpbox.
The desktop client uses exactly the same accounts, files and features as the
browser; it just presents them in a native window.

## How the pieces fit together

```
   Your laptop                       Your phone / browser
   +--------------------+            +--------------------+
   |  dumpbox client    |            |  web browser       |
   |  (desktop app)     |            |  /dumpbox/         |
   +---------+----------+            +---------+----------+
             |                                  |
             +--------- HTTPS / LAN ------------+
                              |
                    +---------v----------+
                    |   dumpbox server   |
                    |  on one Linux host |
                    |  +----------------+ |
                    |  | files + SQLite | |
                    |  | WebDAV + API   | |
                    |  +----------------+ |
                    +--------------------+
```

The server owns the database, the files, the user accounts, WebDAV access and
all background jobs. The client and browser only talk to it over the network —
they never contain a copy of the server.

## What is stored where

The server keeps only two kinds of things on disk that matter long-term:

- a **data directory** — the database, settings and sessions;
- a **storage directory** — your actual files, trash and upload staging.

Keeping them separate makes backups and moves straightforward. See
[Storage](STORAGE.md).

## Who is responsible for what

dumpbox runs as a container/service on your Linux machine. Your host machine
remains responsible for the operating system, network access, HTTPS certificates,
firewall and any external drives. dumpbox never changes your host firewall,
installs host packages, or starts host Samba services on its own. If you want
remote access, you set up a reverse proxy or VPN using your normal host tools;
we document the supported patterns.

## Words you will see

- **Owner** — the first account, an administrator who manages accounts, quotas
  and storage.
- **Administrator** — an account with the Server Console (`/admin`); the owner
  is always an administrator.
- **Server Console** — the admin area at `/admin` for managing the server.
- **Desktop client** — the optional desktop app; a window onto the same server.
- **Device token** — a credential you create in the web interface for WebDAV
  access; never use your login password for WebDAV.
- **Shares** — links to files/folders already in dumpbox, with optional password
  and expiry.
- **Drop Rooms** — rooms you create where invited people can drop files without
  a full account.
- **Universal Drop** — account-free receiving from an HTTPS link; off by
  default.
- **Local Drop** — device-to-device transfers on the local network.

## Where to go next

- [Features](FEATURES.md) — what you can actually do.
- [Downloads](DOWNLOADS.md) — what to fetch.
- [Server installation guide](SERVER-INSTALL.md) or
  [Desktop client installation guide](CLIENT-INSTALL.md).
