# Parley

A Mac app for working with Claude Code, or with ChatGPT, the way you'd message a person. You ask, it works, and it checks with you before it touches anything.

![Approving an edit in Parley](docs/approve.png)

[Watch the 30-second demo](docs/demo.mp4). It shows the real app and the real Claude Code, with the model's replies scripted so it plays the same every time.

## What you can do

- **Talk.** Each conversation belongs to a project folder. Replies stream in as bubbles, and the reading, editing and running in between folds into one line you can open.
- **Decide.** Edits and commands arrive as a card with the actual diff or command. Allow it, always allow it, or say no and what you'd rather have.
- **See how much freedom you gave.** A pencil on a conversation's globe means Claude can edit freely, a checklist means it can only plan, a lightning bolt means you've allowed everything, and no badge means it asks first. Point at one of your messages to see which it was sent under.
- **Review.** Read every change since your last commit, comment on a line to send it back, and tick files off. If a file changes after you ticked it, the tick comes off. Only reviewed files can be committed.
- **Add what it needs.** The plus button beside the message box adds files, photos or a whole folder, and lists your project's files and Claude's slash commands. Claude can use a folder you add the way it uses the project, under the same rules, for the rest of that conversation.
- **Say it instead.** Click the microphone in the message box (⌘D), talk, and press return. What you said appears where the cursor was, ready to change or send. Your voice is turned into text on your Mac and never leaves it. The first time, your Mac asks whether Parley may use the microphone, and Parley downloads its speech model (252 MB). For Macs with Apple silicon.
- **Choose the model and effort.** Pick both under the message box, per conversation, even partway through.
- **Claude or ChatGPT.** The Model menu has both. Change from one to the other whenever you like: the new one gets a written copy of what it missed, and remembers the rest if you go back to it. That means the company behind it gets to see that part of the conversation too, and Parley says so when it happens.
- **Get replies sooner.** Turn on *Start before you send* at the bottom of the Model menu, and Claude starts on your message when you pause. Until you press Send it only reads files. Guesses you don't use still count toward your plan, so it's off to begin with.
- **Find it again.** Conversations are named after what they're about, and the name keeps up as the work moves on. Double-click a name to choose your own, or right-click for more.
- **Just the chat.** The arrow at the bottom of the sidebar (⌘B) hides it. The same arrow, in the bottom left corner, brings it back.
- **One color per project.** Conversations about the same project share a globe color, and the menu above the list shows just one project. Right-click a conversation to choose its project's color.
- **Your colors.** Parley matches your Mac until you click the sun or moon at the bottom of the sidebar. The dot beside it changes the color theme, black and white included.
- **Run and look.** Each conversation remembers which panels you had open, and has its own terminals, as many as you need, in zsh or bash, with two on show at once if you like. When a dev server starts, there or in Claude's hands, it opens in the preview, and one button attaches a screenshot to your next message.

![Commenting on a line of a change](docs/review.png)

## Get it running

You need a Mac, [Node.js](https://nodejs.org) 22.18 or newer, and [Claude Code](https://code.claude.com/docs) installed and signed in. For ChatGPT, have its Mac app or the [`codex`](https://github.com/openai/codex) command. Either one of the two is enough.

```sh
git clone https://github.com/ashtonabraham/parley.git
cd parley
npm install
npm start
```

After that, double-clicking **Start Parley.command** does the same thing.

`npm run package` builds a `.dmg` in `release/`.

| Shortcut | |
| --- | --- |
| ⌘N | New conversation |
| ⌘K | Find a conversation |
| ⌘↩ | Allow what's being asked |
| ⌘. | Stop |
| ⌘1, ⌘2, ⌘3 | Changes, Terminal, Preview |
| ⌘0 | All three at once |
| `@` and `/` | Mention a file, use a command |

## Privacy

Parley has no server, account or analytics. It runs the `claude` and `codex` commands already on your computer, each under your own sign-in there, and only the one you've chosen gets your messages. Conversations are saved as plain JSON in `~/Library/Application Support/Parley`.

## How it works

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers the design, the decisions behind it and the problems that took some solving.

```sh
npm test           # drives the real Claude Code and Codex against fake local APIs
npm run browser    # the interface in a browser, for quick work on it
```

## Not there yet

Claude and ChatGPT only; no Gemini. ChatGPT asks its questions in words rather than with buttons, and has no slash commands or early start here. No phone companion. Mac only.

Parley is an independent project, not made or endorsed by Anthropic or OpenAI. [MIT license](LICENSE).
