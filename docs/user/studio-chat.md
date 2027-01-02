# The Studio chat

A chat named **Studio** answers questions about a server's settings and changes the simple ones for you. Ask it "Who reviews Tailspin?", "What changed this week?" or "Send the digest at 7 instead". It answers in plain words and links to the page a setting is on. The settings pages stay as they are.

Open it at the top of **Settings**, or from the Workflows page. Each server has one such chat, which belongs to no project, and it is the same one on every device. It can't be moved to a project or to another server, or be turned into a project. With several servers, there is a row for each, with the server's name.

It is there on a server that has the loop's workflows, and it needs a Claude account on that server. Without a default model of Claude's it uses the first Claude model it finds, and you can pick another in the chat. An account whose agents run in a loop box can't be used for it.

## What it can change

| What you ask for                                                                                                                                             | What happens                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| The default model and reasoning of new chats, what sidebar rows show, threads hidden by tag, and a project's daily digest and weekly report with their times | Changed at once                                                 |
| A project's models and reasoning, reviewers, review rounds and waiting times                                                                                 | Changed after your Yes on a card                                |
| Everything else on the server                                                                                                                                | It says where the setting is and links there                    |
| What a device keeps for itself, such as its look and which threads notify you there                                                                          | It can't read or change it, and links to the page that's for it |

Spending limits, keys, accounts, trusted devices, allowed sites, merge rules, turning a project on or off, and server updates are all among "everything else". The server holds the chat to this table, whatever the chat's agent asks for.

- **Undo**: A change made at once shows as one row with the setting, the value before and the value after. **Undo** on it puts the old value back, on any device. If the setting was changed again since, or the project's workflow settings are another project's now, Undo changes nothing and says so.
- **The card**: It shows each setting before and after, and waits for 7 days in the chat and in **Needs you**. Only a Yes from an app you signed in to counts. The settings are looked at again when your Yes comes: if one of them changed meanwhile, or the project they are for, nothing is changed, and the chat says which one. Runs under way keep the settings they started with.
- **No page**: A few settings, such as hiding threads by tag, are on no page of the apps. The chat says so and gives no link.
- **History**: For projects' workflow settings it knows who changed what and when. Of the app's own settings it knows only the changes it made itself.

## What it can reach

Its agent has one tool, the server's own actions for these settings. It has no files, no shell, no repository, no web access, and none of your MCP servers, skills or hooks. Of the app's own settings, it doesn't see a value that can hold a key, an account or an address, only where that setting is. A project's workflow settings it reads as they are, with the sites its agents may open. It takes no files or pictures: a message with one is turned down. Only you write in it, from an app you signed in to that may change settings: no other chat's agent, script, schedule or guest can. Any other app of this server can open and read it, stop it, take a waiting message back, and rename, sort or archive it.

It runs on the server itself, not in a loop box: the server starts its program without any other tool, but no box would hold in a fault of that program.

When the conversation gets long, its older part is summed up and the chat goes on.
