# Mobile notifications

Upstream T3 Code's mobile app gets push alerts, Live Activities, Android live updates and its home-screen widget's activity from T3 Connect's relay, which the host publishes its agents' activity to. V3 Studio has no T3 Connect, so its hosts publish nothing there and a mobile app built from V3 Studio's source gets none of these, whether it reaches the host over a LAN, Tailscale or another route. Its app has no Agent Activity widget. On iPhone and iPad its notification settings hold only the workflow questions switch, below; on Android, and in an iPhone build signed with a Personal Team, which can't get pushes, nothing opens them, and the app ignores a link to them. Its Android app leaves out Firebase Messaging, which only those pushes used. Its iOS app uses Expo's notifications module only for workflow questions, below.

To follow your agents from a phone, open the app: it shows each thread's status while it's connected to the host.

## Workflow questions on iPhone and iPad

A server can tell your iPhone or iPad when a workflow asks you something, straight through Apple, with no relay in between. The notification says "Needs your answer" and the project's name, nothing about the question itself; tapping it opens the question in the app's **Needs you** tab, and the app icon's badge counts what's waiting. Answering it anywhere clears its badge count; a question already answered is never sent.

1. In Apple's developer site, open **Certificates, Identifiers & Profiles** → **Keys** → **+**. Name the key, tick **Apple Push Notifications service (APNs)**, click **Configure**, and choose **Environment: Production** and **Key Restriction: Topic Specific** with the app's bundle ID. Register it, download the `.p8` file (Apple offers it once) and note its Key ID and your Team ID.
2. Copy the `.p8` to the server and, as the Linux user the server runs as, run `v3studio push set-key --key-file AuthKey_XXXXXXXXXX.p8 --key-id XXXXXXXXXX --team-id XXXXXXXXXX` (add `--base-dir` if the server uses one). It keeps the key in the server's secrets folder, readable only by that user, and says where; you can delete the `.p8` then. `v3studio push status` shows whether a key is set, and `v3studio push clear-key` removes it.
3. In the app, open **Settings** → **Notifications** and turn on **Notify me when a workflow needs my answer**, then allow notifications. A server with no key shows it can't send notifications yet.

The same switch also brings a project's daily digest and weekly report, once you turn those on in the workflow settings: one notification each, with "Daily digest" or "Weekly report" and the project's name. Tapping it opens the dispatcher's thread, where the digest is.

Questions already open when you turn it on aren't sent. Signing the phone out of a server, or turning the switch off, stops that server's notifications. Android gets none.
