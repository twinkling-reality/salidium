# Security policy

## Reporting a vulnerability

Please do not open a public issue for a vulnerability, suspected credential, or accidentally
committed user data. Use GitHub's private vulnerability reporting for this repository:

https://github.com/twinkling-reality/salidium/security/advisories/new

Include the affected version or commit, operating system, reproduction steps, impact, and any safe
supporting material. Do not attach real transcripts, databases, tokens, provider settings, or other
people's data. Use a minimal synthetic reproduction whenever possible.

If a live credential is exposed, revoke or rotate it before attempting repository-history cleanup.
History removal is not a substitute for credential rotation.

## Supported versions

Before the first stable release, security fixes target the latest release and the current `main`
branch. After stable releases begin, this section will list the supported release lines explicitly.

## Security boundary

Salidium is a local application. Its daemon listens on `127.0.0.1`, authenticates requests, and
stores state under the current operating-system account. It is not a sandbox against another
process already running as that same account. The optional written explanations, their personalized
wording and questions about a session may invoke the user's installed provider CLI and therefore may
contact that provider; `salidium explanations off` disables all three.

Nothing else is open to the network until you pair a device with `salidium companion pair`, which
asks first. That opens a second listener, for paired devices only:

- It is a separate port on one address you agreed to. The owner token does not work there, so
  neither does anything that changes state. A paired device can read everything the interface shows:
  every session, raw records included, your settings and guidance for explanations, the path of your
  home folder, and the state of hooks and storage. Without a paired device's key, the port gives out
  the interface's empty page and no session data.
- It is plain HTTP unless you give a certificate. Anyone who can watch the network can then read
  what the paired device shows, and can copy its key and use it. Use a certificate, or a private
  network that encrypts, on any network you do not trust.
- A device's key does not expire. `salidium companion revoke` ends one device's access and
  `salidium companion disable` closes the listener, both without a restart: open streams get
  nothing more, and are cut within about a second.
- The address stays as you set it. If another network gives this computer the same address, the
  listener answers there too.

The main port trusts anything that reaches it from this computer. If you forward it to a network
yourself, with a tunnel or a proxy, the owner token works from there. Forward the companion port
instead.

See [docs/architecture.md](docs/architecture.md) for the complete local trust and evidence model.
