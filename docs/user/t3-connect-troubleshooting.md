# T3 Connect troubleshooting

V3 Studio has no T3 Connect: no build or server of V3 Studio can turn it on, so there is no T3 Connect connection to troubleshoot. Reach your host over a LAN, Tailscale, a VPN, your own proxy, or SSH instead ([Remote access](./remote-access.md)), and for a connection that fails, open **Settings → Environments**, select the environment, and choose **Details** to see which check fails.

This page stays because T3 Connect's code, which V3 Studio keeps in its source but never runs, links to the sections below.

## The host's tunnel is offline

V3 Studio's host runs no T3 Connect tunnel. See [Remote access](./remote-access.md).

## Port 7844 is blocked on the host

V3 Studio's host runs no `cloudflared` and makes no connection on port 7844.

## The tunnel works, but T3 Code does not answer

V3 Studio's host runs no T3 Connect tunnel. If V3 Studio stops when SSH disconnects, see [background-service troubleshooting](./background-service.md#troubleshooting).

## T3 Code on the host returned an error

The host answered but couldn't complete the request. A full disk on the host is one cause.

1. Check that the host has free disk space.
2. Restart V3 Studio on the host (`v3studio service restart` for a background service).
3. If it keeps failing, copy the diagnostics from **Details** and look for the trace ID in V3 Studio's log on the host.

## The T3 Connect address does not resolve or answer

V3 Studio's hosts have no T3 Connect address.

## This device can't reach T3 Connect

V3 Studio's clients don't contact T3 Connect.

## Sign-in, account, or link problems

V3 Studio has no T3 Connect sign-in, account or link.

## The clock is off

T3 Connect's signed proofs aren't used by V3 Studio.

## The host runs an older T3 Code

To update V3 Studio on the host, see [Updating V3 Studio](./updating.md).

## T3 Connect returned an error

V3 Studio doesn't contact T3 Connect, so it gets no errors from it.
