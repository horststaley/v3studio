# Mobile notifications

Upstream T3 Code's mobile app gets push alerts, Live Activities, Android live updates and its home-screen widget's activity from T3 Connect's relay, which the host publishes its agents' activity to. V3 Studio has no T3 Connect, so its hosts publish nothing there and a mobile app built from V3 Studio's source gets none of these, whether it reaches the host over a LAN, Tailscale or another route. Its app has no Agent Activity widget, nothing in it opens notification settings, and it ignores a link to them. Its Android app leaves out Firebase Messaging, which only those pushes used. Its iOS app still links Expo's notifications module, though nothing in it asks for notification permission or registers for pushes.

To follow your agents from a phone, open the app: it shows each thread's status while it's connected to the host.
