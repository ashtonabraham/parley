# How Parley works

Parley is an interface for Claude Code and for Codex, which is how ChatGPT works on your computer. It does not call a model itself: it runs the `claude` or `codex` command and turns what it says into a conversation. That keeps your sign-in, settings, permissions and project instructions exactly as they are in the terminal.

```
 Interface (React)            src/ui        sandboxed, no Node access
        │  28 typed calls ↓   events ↑      src/shared/types.ts
 Desktop shell (Electron)     src/main      windows, menus, notifications
        │
 Engine (plain Node)          src/core      knows nothing about Electron
        ├── claude or codex   one process per active conversation, JSON over stdio
        ├── git               changes, discard, commit
        ├── pty               shells, as many per conversation as you open
        └── JSON files        conversations and threads
```

The line that matters is between the engine and everything else. The engine imports neither Electron nor React, so the same code runs in the app, behind a small local server in a browser (`scripts/browser.ts`), and directly in tests.

## Talking to Claude Code

Claude Code can speak newline-delimited JSON on stdin and stdout. Chat messages go each way, and so do *control* messages, a small request and response protocol. Parley sends "change model", "change effort" and "interrupt". Claude Code sends "may I use this tool?" and waits for the answer. `src/core/agent.ts` is the only file that knows this format. Everything past it sees fourteen event types such as `text-delta`, `ask` and `turn-end`.

Details that shaped it:

- **Matching streamed text to finished text.** Words arrive as numbered blocks inside a message. The finished text then arrives separately, without the number. Finished blocks come in the order they opened, so each one settles the oldest open bubble.
- **Every request gets a reply.** If Claude Code asks something Parley doesn't recognize, it gets an error back rather than silence. Otherwise a new kind of request in a future version would hang the conversation.
- **Lost sessions.** Conversations continue with `--resume`. If Claude Code has cleared the session, Parley says so in the thread, starts a new one and resends your message.
- **Names come from Claude Code too.** It can title a conversation from a short description. Parley sends the opening and the latest messages, after the first reply and then less and less often. A name you typed yourself is never replaced. It won't take instructions on how long a title should be, so `shortName` drops words from the end until it fits on one line of the sidebar.
- **Quiet processes are closed** after 15 minutes and resumed by your next message, so twenty old conversations don't mean twenty processes.
- **A process is started before it's needed.** With real settings and plugins, starting takes a quarter to half a second, which used to be part of the wait for a reply. Now it happens when you make a conversation, move the pointer to the message box or start typing. Nothing is sent to a model, so it uses none of your plan. Only one process you haven't used yet is kept at a time, looking at a conversation starts nothing, and if starting early fails it's quiet: sending tries again and says what's wrong.

### Changing between Claude and ChatGPT

A conversation's model says who replies: ChatGPT's models start with `chatgpt/`. Neither can read the other's sessions, so each keeps its own, and the thread in Parley is what they share.

- **Nothing happens until you send.** Choosing another model only closes the process. The change is made when the new one has started on your message, so looking around in the menu costs nothing, and neither does finding out that you're signed out.
- **It gets what it missed, in writing.** `recount` lists who said and did what, up to 60,000 letters, and that goes in front of your message. Parley remembers how much of the thread each has heard, so going back sends only what came after, and the earlier session carries on with all it knew.
- **Parley says where it went.** A line in the thread tells you that the other company has that part now too. Nothing else crosses over: a conversation is only ever named by the one it's with.
- **Not in the middle of a reply.** You'd have two of them working on the same files.

### Starting before you press Send

This is off unless you turn it on, at the bottom of the Model menu. When you pause for about a second, or point at Send, Claude gets the message as it stands. If that's what you send, its reply is already on the way. If not, it's thrown away. `src/core/ahead.ts` runs one such guess at a time, with these rules:

- **It happens in a copy.** `--fork-session` copies the conversation, so the real one never hears about a message you didn't send. If you do send it, the copy becomes the conversation. The session you began with is kept, and copies in between are deleted once the next one is known to contain everything in them.
- **It only looks at files.** Claude Code asks Parley before every tool, through a `PreToolUse` hook, whatever your settings or the mode allow. `Read`, `Glob` and `Grep` go ahead. Anything else waits until you press Send, and is then allowed or asked about as usual. If Parley goes away while something is waiting, it never runs.
- **It proves the hook works first.** Claude Code has to call a second hook, `UserPromptSubmit`, before it begins. If it hasn't, the copy is stopped before the model is asked anything.
- **It doesn't set off your own hooks.** They would run for a message you haven't sent, so if you have any, in settings or a plugin, Claude waits for Send and Parley says why.
- **It stays out of the way of things a copy would lose**: a command running in the background, a permission given for this session, or an MCP tool that may have something open.
- **Nothing is left behind.** Changing the message, mode, model or effort, going to another conversation, quitting, or two minutes passing stops the copy and deletes its transcript. The one exception is Parley itself being killed: that transcript stays until Claude Code clears its old sessions.
- **It costs something.** A guess you don't use still counts toward your plan, so there are at most three for one message, plus one when you point at Send.

## Talking to ChatGPT

`codex app-server` also speaks JSON over stdio, in its own way. `src/core/codex.ts` is the only file that knows it. It has the same methods as `agent.ts` and says the same things in the same event types, with each step described as the tool of Claude Code's that does the same. So the engine, the cards and the thread hardly know which of the two is replying.

ChatGPT's Mac app brings its own copy of Codex, and Parley looks there last, after your PATH. OpenAI [allows](https://learn.chatgpt.com/docs/app-server.md) local and open-source apps to use Codex's sign-in this way, but not commercial or hosted ones.

Details that shaped it:

- **The sandbox decides, not a description.** Codex runs commands in a sandbox that macOS enforces. In "Ask first" that's read-only and offline, so ChatGPT can look around without a question for every `cat`, and has to ask to run anything for real. Codex also says what it thinks a command does, and Parley ignores it: `find . -delete` is called a listing. The price is that ChatGPT can read any file on your computer without asking, which the menu says.
- **You answer, not another model.** With some accounts Codex lets a model approve requests. Parley always asks for them to come to you.
- **Less freedom stops the reply.** Given a stricter mode partway through, Codex answers that it's fine and carries on as before. So if the reply could still do what you've just ruled out, Parley stops it and says why. More freedom works at once, since Parley can say yes for you. Even then `.git`, `.codex`, `.agents` and links that lead out of the project are still asked about.
- **Stop means stop.** Codex ends the reply but leaves its command running. Parley closes the process as well, which ends both, and your next message resumes the conversation.
- **Your settings stay yours.** Starting a conversation with a wide sandbox marks the project as trusted in your Codex settings, without a word. So every conversation starts read-only, and the sandbox comes with each message instead.
- **A no has no room for a reason.** Codex takes only yes or no, so what you'd rather have is sent along as a message, just before the no.
- **Commands are shown whole.** They arrive wrapped in a call to your shell. Parley takes that off only if every quote is accounted for, and shows the lot if not. A command that runs in another folder says which.

## Decisions

**Electron rather than SwiftUI.** SwiftUI would be smaller and more native. But this app is mostly formatted text, highlighted code, a terminal emulator and a web preview, which are things the web platform already does very well. Electron also means the full interface can be tested by a browser automation tool. The cost is a much larger download and more memory.

**A badge carries permission, and color is yours.** "Edit freely", "Plan only" and "Allow everything" put a badge on the conversation's globe, and the same symbols are in the menu under the message box. "Ask first" is the usual mode, so it has no badge. The mode is also stored on each message, not looked up later, because looking back over an agent's work the question is what it was allowed to do when you said this.

**"Allow everything" is Claude Code's own mode**, `bypassPermissions`, rather than Parley saying yes to each request. So what Claude Code never lets through still isn't: your deny rules block, your rules to be asked still ask, and so does deleting your home or project folder. If your settings turn the mode off, Parley says so and goes back. A process has to be started with `--allow-dangerously-skip-permissions` for the mode to be chosen later. That flag alone allows nothing, which the tests check for each of the other modes. Choosing it is for one conversation, and new ones ask first.

**One switch for light and dark.** Styles, the terminal and the page in the preview all follow `prefers-color-scheme`. Choosing a theme only tells Electron to answer that question differently, so nothing needs to know there is a choice. It's saved in `settings.json`, which is read before the window opens so it never flashes the wrong color.

**Light and dark fade as one picture.** Styles, the terminal and the preview all follow the Mac's setting, and each would need its own fade. Instead `theme.ts` uses a view transition: the browser keeps a picture of the window as it was, and fades it away on top of the live one. The live window stays out of the transition, because the browser won't let you click anything that's in one. The sidebar is see-through, and the Mac changes the layer behind it all at once, so the sidebar turns solid just before that and see-through again as the fade ends. Click again partway and the picture fades back in from there; the theme changes back at the end, while the picture still hides it.

**The color theme is one variable.** Everything colored uses `--accent`, and nothing else changes it, so your color means the same thing everywhere. Each theme is dark enough for white text, apart from White, which brings dark text with it in `--on`. Black and White are also the color of the page in one of the two modes. There they fill things in with a thin edge, and lines and words on the page use a gray, `--tint`.

**A conversation's globe is worked out, not drawn.** `globe.ts` places the lines of its near side on a tilted sphere and hands the browser one gap's worth of turning, which it repeats. Its color belongs to the project, so conversations about the same code look alike. It's saved with each conversation, and a new project gets one from `unusedColor`, which looks at every color in use, so no two projects match, and a new one looks nothing like the latest few. You can choose another from the menu of any conversation there, which changes them all. Black and white are only ever your choice. Where their thin lines would vanish into the page, they're drawn in gray. The filter above the list uses the same colors. It's only there with more than one project, and it isn't remembered, so nothing is ever missing when you open the app. With Reduce Motion on, the globe stays still and only the flash remains, slowed down.

**The dots grow into the reply.** The dots and the reply that follows are the same element: replies are keyed by their number in the conversation, so the next one takes over the dots' bubble. In `Bubble.tsx` the words are laid out at their full size straight away, and the bubble catches up on a spring that keeps its speed as more words come. A new bubble starts as a circle and grows the same way; a picture is uncovered instead, since resizing it would squash it. The dots wait a moment before showing after a reply, since Claude Code is still "working" briefly after its last words.

**Cards open and fold.** Anything that wants an answer is a `Card.tsx`. It opens from a circle on the same kind of spring as a bubble, and its content is laid out once at full size, so it can be answered before it has finished opening. An answered request folds away into its step, which tells the rest. The conversation keeps it only until it has folded, and it takes its margins with it, or everything below would drop at the end. An approved plan stays to be read, and only its buttons go. A `MutationObserver` hears about changes inside a card before they're painted, so it can start from the size it was.

**Following the conversation.** `Thread.tsx` keeps one number: how far the end is from what you see. A new message adds to it, and it glides to nothing on the same kind of spring. Growing bubbles and window resizing are smooth already, so the view stays right with those, at whatever distance is left. Opening a conversation goes to its end at once. What you send stays in the message box until it's in the conversation, so both change in the same frame and nothing jumps.

**Sliding is laid out once.** Showing or hiding the sidebar or a panel changes the width of nearly everything, and doing that on every frame would re-wrap the whole conversation and resize the terminal each time. `slide.ts` notes where each part is, switches to the final layout in one go, then draws each part where it was and lets it glide into place, which the graphics layer does without laying anything out again. Words that end up on other lines cross-fade. A closed panel stays in the page until it has slid out, and reopening it before then turns it around.

**A folder you add is access, not just a path.** Claude Code asks before reading outside the project. Adding a folder tells it, even mid-conversation, to treat that folder like the project: reading is free, and changing files follows the conversation's mode. The list is saved with the conversation and handed over again each time Claude Code starts, minus any folder that no longer exists.

**Panels move without restarting.** Changes, terminal and preview can be open together, stacked in the order you open them, or side by side when there's room. They're always siblings in one grid and only their placement changes, so rearranging them never restarts a shell or reloads the page being previewed. Terminals work the same way: they share one space with one or two on show, and the hidden ones keep the size they'd be shown at, so switching never disturbs a running program. The tabs and the split button only appear once there are two.

**Speech becomes text on this Mac.** `src/ui/voice.ts` records, and `src/ui/Voice.tsx` is the bar that takes the place of the message while you talk. `src/main/speech.ts` keeps the model, OpenAI's Whisper in its "small" size: it downloads one pinned version the first time, checks every file, and only then gives it its name. The model runs in a process of its own, `src/main/listener.ts`, because it takes well over a gigabyte of memory. That process starts when you start talking, closes after two minutes without use, and never outlives Parley. Whisper makes things up when nobody is speaking and hears 30 seconds at a time, so `src/shared/sound.ts` leaves out silence and steady noise, and cuts long recordings in the pauses. (The speech library can join long recordings itself, but lost words doing it.) macOS asks about the microphone once per app, and counts whatever a terminal starts as part of the terminal's app, so `npm start` opens a copy of Electron named Parley (`scripts/start.mjs`), and `src/main/microphone.ts` has it ask again if you said no and click the microphone anyway. Only Parley's own page may use the microphone, nothing may use the camera, and a recording is never saved. What runs the model isn't made for Intel Macs, so the button isn't there on them.

**Each conversation has its own panels.** What's open is remembered by conversation, and stays remembered after a restart, though what was running in a terminal doesn't. Only opening and closing one slides. Going to another conversation just shows what's open there, and cuts short any slide that's still going.

**Reviewed is a fingerprint, not a flag.** Ticking a file stores a hash of its diff. When the agent edits it again the hash no longer matches, and the tick clears itself. Commits are limited to files whose tick still holds, so you can't commit code you haven't seen by accident.

**Discarding is recoverable.** Undoing changes moves the current version to the Trash before restoring the committed one.

**JSON files, not a database.** There is one small index and one file per thread. Saves are grouped, then written to a temporary file and renamed into place, so a crash leaves the last good copy. A file that can't be read is set aside, never overwritten.

## Problems worth writing down

**The home folder that was a Git repository.** Git looks upward for a repository. If your home folder is one, as it is for people who track their dotfiles, every project without its own repository appears to belong to it. Parley would have scanned, and offered to discard, everything in the home folder. A repository rooted at home now doesn't count unless you opened home itself.

**File names that are patterns.** `[id].tsx` is an ordinary file name in many web projects, but to Git it also matches `i.tsx` and `d.tsx`. Every command that changes files uses `--literal-pathspecs`.

**Being pulled back down.** The thread follows new text while you're at the bottom. Scrolling up should stop that, but the scroll event arrives a moment after the scroll, and a word landing in between would yank you back. Parley now compares the real scroll position before following. A test that passed only some of the time found this.

**A bare PATH.** Apps opened from Finder don't get your shell's PATH, so `claude`, `node` and anything from Homebrew are missing. At launch Parley asks your login shell for its PATH, with a time limit in case the shell's setup hangs.

**Two versions at once.** On a Mac, closing the window doesn't quit the app. Rebuild it, open it again, and the old process would load the new interface over the old engine. The terminal went blank and new features quietly went missing. Each build now carries a stamp, and Parley restarts itself if the one on disk is newer than the one running.

## Safety

The agent's output is untrusted: it can repeat text from any file or web page it reads.

- The interface is sandboxed, with context isolation and a content security policy that allows only its own scripts.
- Replies are sanitized after Markdown is rendered. Remote images become links, because loading one would tell its server that you'd read the message.
- The main process accepts calls only from Parley's own page, and only the listed methods. The preview is a sandboxed frame, limited to addresses on this computer.
- The interface picks a shell by name from the engine's short list. It can't name a program to run.
- File paths from the interface are checked to be inside the project before anything is changed.

## Tests

`npm test` runs four layers:

1. **Units**: diff parsing, line splitting, storage, wording, and Git against real temporary repositories.
2. **Engine**: drives the *real* Claude Code and the *real* Codex. Only the models are fake: `test/support/mock-anthropic.mjs` and `mock-openai.mjs` are small local servers with scripted replies, used with a throwaway home folder and a made-up key. If an update to either changes the protocol, these tests fail. Codex is found on the PATH or in ChatGPT's app, or wherever `CODEX` says.
3. **Interface**: a real browser clicks through approving, reviewing, committing, the terminal, the preview and the rest, on top of the same real CLI.

4. **App**: the real Electron app, for what a browser can't show: the native terminal, screenshots of the preview, and replacing an older copy that's still running.
