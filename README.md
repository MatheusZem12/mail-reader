# Mail Reader

A local e-mail client for **Gmail and Outlook, together in one inbox**, built with Electron. There is no server behind it: your computer talks straight to the Google and Microsoft APIs, and everything it keeps (sign-in tokens, a cache of your mail) stays on your machine, encrypted.

> ⚖️ **Before using it, read the [Terms of Use](TERMS-OF-USE.md).** Acceptance is requested on the first use of the app. In short: personal use is free of charge; **any monetization built on the project requires sharing 50% of the profit with the author** (details in the document).

## What it does

**Reading**

- One inbox for every account, merged by date, with a reading pane beside it
- Folders: **Inbox, Starred, Sent, Archive, Spam, Trash**, with unread counters
- Whole conversations, the newest message open and the earlier ones one click away
- Search by sender, subject and content (`from:shopco` works on both providers), a period filter, unread-only, one account at a time, newest or oldest first
- New mail is fetched on its own every two minutes, with a desktop notification when the window isn't in front
- Attachments: save to disk, images embedded in the message shown in place
- Adjustable zoom for the message body

**Writing**

- New message, **reply, reply to all, forward** — with attachments, Cc and Bcc
- Replies stay in the same conversation, in Gmail and in Outlook
- A `mailto:` link in a message opens the compose window

**Organizing**

- Read/unread, star, archive, spam / not spam, trash, restore, delete forever — on one message or on a selection
- **Undo** for archive, trash and spam
- Empty the trash or the spam folder of every account at once
- **Automator** — saved cleanup rules. Each rule holds one or more **senders** separated by `;` (e.g. `acmebank;shopco;newsletter`) and moves to the trash every inbox e-mail **received from** them. A run first shows how many e-mails each rule found and moves nothing until you confirm.
  Mentioning the name in the subject or body doesn't count: the sender's address is split on every special character (`@ . _ -`) and some piece has to **equal** the term — `acmebank` matches `x@e.acmebank.com`, `acmebank@gmail.com` and `no-reply_acmebank@mkt.com`, while `acme` matches nothing and `bb` doesn't catch `@abbott.com`. What you type is normalized to lowercase without spaces (`ACME BANK` → `acmebank`); a term with a separator (`shopco.com`) requires the pieces in that order, next to each other.
- **Domains** — who has ever e-mailed you, grouped by domain: the closest thing a mailbox has to a list of the sites where you have an account. From a domain you can jump to its e-mails or create a cleanup rule for it.

**Privacy**

- **Remote images are blocked** until you ask for them (per message, or always for a sender you trust). A remote image is how a sender learns that you opened a message, when, and from which IP address.
- An **Unsubscribe** button when the sender provides the standard header
- Hovering a link shows where it really leads; links open in your browser, never inside the app

## Shortcuts

| Key | Action |
| --- | --- |
| `↑` `↓` or `K` `J` | Previous / next e-mail |
| `Shift` + `↑` `↓` | Select several in a row |
| `C` or `Ctrl` + `N` | New message |
| `R` / `A` / `F` | Reply / reply to all / forward |
| `E` | Archive |
| `Delete` or `#` | Move to the trash (in the trash: delete forever) |
| `!` | Mark as spam |
| `S` | Star |
| `U` | Read / unread |
| `Z` | Undo |
| `/` | Search |
| `Esc` | Clear the selection, close a dialog |
| `Ctrl` + `Enter` | Send (in the compose window) |
| `F5` | Sync now |
| `Ctrl` + `=` `-` `0` | Body zoom |

## Requirements

- Node.js 20+ and npm (only to install and launch; the app has **no runtime dependencies** besides Electron itself)
- Linux, macOS or Windows. On Linux, a keyring (GNOME Keyring or KWallet) is needed for the local encryption to be effective — Preferences tells you if none was found.

## Running

```bash
./start.sh            # installs on first run, then launches
```

or by hand:

```bash
cd source
npm ci
npm start
```

### Install as a desktop app (Linux)

Creates a launcher in the applications menu, with an icon:

```bash
./install-desktop.sh              # installs/updates the launcher
./install-desktop.sh --uninstall  # removes it
```

## First use

1. The app shows the Terms of Use, then the **"Set up OAuth"** screen with a step-by-step tutorial.
2. **You create your own OAuth credentials** at Google and/or Microsoft (once, free of charge) and paste the codes into the app. It saves them **in your machine's local `.env`** — nothing comes embedded, nothing is sent anywhere.
3. Click **"Sign in with Google"** or **"Sign in with Outlook"**: your browser opens the provider's official page, you authorize, done. Add as many accounts as you like.

### Google (Gmail)

1. Open [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) and create a project (any name).
2. Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com).
3. Set up the **OAuth consent screen** (type **External**).
4. Under [Audience → Test users](https://console.cloud.google.com/auth/audience), **add your Gmail** (without it the sign-in fails with error 403).
5. Still under [Audience](https://console.cloud.google.com/auth/audience), click **Publish app** (status **In production**). ⚠️ While the project stays in **Testing**, Google **expires the sign-in every 7 days**. Once published it doesn't expire on its own. Since the Gmail scope is sensitive, the sign-in then shows an "unverified app" warning — go to **Advanced → Go to (unsafe)**; Google's verification is only needed to distribute the app to other people.
6. Under **Credentials → Create Credentials → OAuth client ID**, type **Desktop app**.
7. Copy the **Client ID** (`...apps.googleusercontent.com`) and the **Client Secret** (`GOCSPX-...`) into the app's setup screen.

### Microsoft (Outlook)

1. Open [Azure → App registrations](https://portal.azure.com/#blade/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) → **New registration** (personal + organizational accounts).
2. Under **Authentication → Add a platform → Mobile and desktop applications**, add the redirect URI `http://localhost:42814/oauth2callback`.
3. Copy the **Application (client) ID** into the app.

Redirect URIs used: Google `http://localhost:42813/oauth2callback` (allowed automatically for Desktop apps), Microsoft `http://localhost:42814/oauth2callback`.

### Another computer?

The Google/Azure setup is done **only once**. On the new computer, copy `source/.env` there — or paste the same codes again on the setup screen.

### Coming from version 1?

Sign in to your **Outlook** accounts once more (Accounts → Sign in with Outlook). Version 2 asks Microsoft for permission to send mail and keeps the session across restarts, which the old sign-in didn't. **Gmail** accounts carry over as they are.

## Security

- **No author server.** The only hosts the app talks to are Google's and Microsoft's.
- **Your credentials, your machine.** Client IDs/Secrets are created by you and live only in `source/.env`, which git ignores.
- **Tokens and the mail cache are encrypted** with the operating system's keyring (Electron `safeStorage`); files are written with owner-only permissions.
- **Sign-in** uses the authorization-code flow with PKCE and a one-time `state`, on a listener bound to the loopback interface only.
- **An e-mail can't run anything.** Its HTML is shown in a sandboxed frame with no scripts and no forms, under a content policy that allows nothing from the network but images — and those only when you say so. The window itself is sandboxed, has no access to Node.js, cannot navigate away, and the main process refuses any network request from it that isn't an image.
- **No runtime dependencies.** The mail APIs are called with plain `fetch`; the only package installed is Electron.

## Project layout

```
source/
  electron.js, preload.js     entry point and the bridge the window is allowed to use
  src/main/                   main process: OAuth, Gmail and Graph clients, storage, IPC
  src/renderer/               the window: screens, services, styles
  test/unit/                  unit tests (plain Node) — providers run against fake servers
  test/e2e/                   the whole app, windowless, against the same fakes
```

## Tests

```bash
cd source
npm test          # unit tests
npm run test:e2e  # end to end: the real app with no visible window and a fake network
npm run test:all
```

Neither suite touches your accounts, your `.env` or the internet.

## License and Terms of Use

This project is open source with conditions: see [TERMS-OF-USE.md](TERMS-OF-USE.md).

- ✅ **Personal use:** free of charge (read, study, modify, run).
- 💰 **Commercial use/monetization** (sale, subscription, advertising, SaaS, paid distribution, derivatives): requires **notifying the author in advance and sharing 50% of the profit**.
- 🔁 **Redistribution:** allowed as long as the Terms, the attribution of authorship and the acceptance screen on first use are kept.

Contact for commercial licensing: **matheuslajazem@gmail.com**
