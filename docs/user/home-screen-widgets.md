# Home Screen widgets

> Home Screen widgets are in preview, and V3 Studio's mobile app can't place them yet. Start the V3 Studio server with `T3CODE_FEATURE_FLAGS=home_widgets` to give agents the widget tools. The app that places widgets on a phone's Home Screen is a newer mobile app of upstream T3 Code's that V3 Studio doesn't ship, so in V3 Studio's mobile app a widget's card says "Home Screen widgets aren't supported in this app."

Ask any agent to make a widget for your phone, such as "a widget with my open PRs and which ones fail CI" or "a scoreboard for tonight's game". The agent gathers the data, lays it out as text, gauges and checklists, and saves the widget to that environment. No V3 Studio app shows a saved widget yet: in the web and desktop apps, the thread that made it says Home Screen widgets aren't supported yet.

## What a widget can hold

Ask for interactive pieces and the agent adds them, though no V3 Studio app can show or use them yet:

- **Buttons** open a web page, send a message to the thread that made the widget (handy for "Refresh"), or run one of your scheduled tasks.
- **Checklists** to tick off and **counters** to step with − and +.

## Keep it up to date

A widget shows what the agent last wrote. To refresh it on a schedule, ask for that too, for example "update this widget every morning at 8": the agent sets up a [scheduled task](./project-settings.md) that rewrites it.

## Remove a widget

Ask an agent to delete it.
