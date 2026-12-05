# Mobile notifications

Upstream T3 Code's mobile app gets push alerts, Live Activities, Android live updates and its home-screen widget's activity from T3 Connect's relay, which the host publishes its agents' activity to. V3 Studio has no T3 Connect, so its hosts publish nothing there and a mobile app built from V3 Studio's source gets none of these, whether it reaches the host over a LAN, Tailscale or another route. Settings that would turn them on, such as **Publish agent activity** on the host or **Device Notifications** on mobile, change nothing.

To follow your agents from a phone, open the app: it shows each thread's status while it's connected to the host.
