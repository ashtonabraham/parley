// The contract between the engine (src/core) and the interface (src/ui).
// Everything here must survive structured cloning and JSON.

/** Project colors that aren't on the ring. You can choose them, but a new project never gets one by itself. */
export const BLACK = -1, WHITE = -2;

/** How much the agent may do without asking. */
export type Trust = 'ask' | 'edits' | 'plan' | 'anything';

/** Whose model replies. Each works through its own command, with your own sign-in there, and keeps its own memory of a conversation. */
export type Maker = 'claude' | 'chatgpt';
export const MAKERS: Record<Maker, { name: string; company: string; runs: string; signIn: string }> = {
  claude: { name: 'Claude', company: 'Anthropic', runs: 'Claude Code', signIn: 'claude auth login' },
  chatgpt: { name: 'ChatGPT', company: 'OpenAI', runs: 'Codex', signIn: 'codex login' },
};
/** What the names of ChatGPT's models start with in Parley. */
export const CHATGPT = 'chatgpt/';
export const makerOf = (model: string): Maker => (model.startsWith(CHATGPT) ? 'chatgpt' : 'claude');

/** How hard the model thinks. 'default' leaves it to Claude Code, or to the model. */
export type Effort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type Status = 'idle' | 'working' | 'needs-you';

export interface Conversation {
  id: string;
  title: string;
  /** True once the person has renamed it; stops automatic titling. */
  titled: boolean;
  /** How many messages you had sent when it was last named automatically. */
  namedAt?: number;
  cwd: string;
  trust: Trust;
  model: string;
  effort: Effort;
  /** The session id Claude Code or Codex gave it, used to resume after a restart. */
  sessionId?: string;
  /** Whose session that is, if it isn't Claude's. */
  maker?: Maker;
  /** Sessions with the other makers, and how much of the thread each has heard, for when you go back. */
  memories?: Partial<Record<Maker, { session: string; copied?: boolean; heard: number }>>;
  /** That session is a copy Parley made by starting before you pressed Send. Once another has replaced it, it can go. */
  copied?: boolean;
  createdAt: number;
  updatedAt: number;
  preview: string;
  unread: boolean;
  status: Status;
  /** Its globe's place on the ring of colors, from 0 to 1, or `BLACK` or `WHITE`. The same for every conversation in a project. */
  color: number;
  /** Folders you added. The agent may use them just as it does the project. */
  folders?: string[];
}

export interface Attachment {
  name: string;
  path: string;
  mime: string;
  /** Small data URL for images, shown in the thread. */
  thumb?: string;
}

/** The type of an attachment that is a whole folder. */
export const FOLDER = 'inode/directory';

/** An attachment on its way in. Pasted data has no path yet. */
export interface Upload {
  name: string;
  mime: string;
  path?: string;
  /** Base64, without the data: prefix. */
  data?: string;
  thumb?: string;
}

export interface UserItem { kind: 'user'; id: string; at: number; text: string; attachments: Attachment[]; trust: Trust }
export interface AgentItem { kind: 'agent'; id: string; at: number; text: string; streaming?: boolean }
export interface ToolItem {
  kind: 'tool'; id: string; at: number;
  tool: string;
  /** Plain-language summary, e.g. "Edited src/app.ts". */
  label: string;
  /** What it acted on: a command, a path, a query. */
  detail: string;
  state: 'running' | 'done' | 'failed' | 'stopped';
  output?: string;
}
export type AskState = 'pending' | 'allowed' | 'always' | 'denied' | 'cancelled';
export interface AskItem {
  kind: 'ask'; id: string; at: number;
  tool: string;
  label: string;
  detail: string;
  /** Before/after text for edits, so you can judge the change in place. */
  edit?: { before: string; after: string };
  /** Its own words on why it's asking. */
  why?: string;
  /** Label for the "always" button, when there is one. */
  always?: string;
  state: AskState;
}
export interface PlanItem { kind: 'plan'; id: string; at: number; plan: string; state: AskState }
export interface Question { question: string; header: string; multiSelect: boolean; options: { label: string; description?: string }[] }
export interface QuestionItem { kind: 'question'; id: string; at: number; questions: Question[]; answers?: Record<string, string>; trust?: Trust; state: AskState }
export interface NoteItem { kind: 'note'; id: string; at: number; text: string; tone: 'quiet' | 'problem'; action?: 'sign-in'; maker?: Maker }

export type Item = UserItem | AgentItem | ToolItem | AskItem | PlanItem | QuestionItem | NoteItem;

export type Decision =
  | { type: 'allow' }
  | { type: 'always' }
  | { type: 'deny'; reason?: string }
  | { type: 'answers'; answers: Record<string, string> };

export interface SlashCommand { name: string; description: string }
export interface ModelOption { value: string; name: string; description: string; efforts: Effort[] }

// ── Code changes ─────────────────────────────────────────────────────────────

export interface DiffLine { type: 'add' | 'del' | 'same'; text: string; oldNo?: number; newNo?: number }
export interface Hunk { header: string; lines: DiffLine[] }
export interface FileChange {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  added: number;
  removed: number;
  binary: boolean;
  /** Set when the diff was too large to show. */
  truncated: boolean;
  hunks: Hunk[];
}
export interface Changes { repo: boolean; branch?: string; files: FileChange[]; more: number }

// ── Engine → interface ───────────────────────────────────────────────────────

export type EngineEvent =
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'removed'; id: string }
  | { type: 'item'; conversationId: string; item: Item }
  | { type: 'delta'; conversationId: string; itemId: string; text: string }
  | { type: 'files-touched'; conversationId: string }
  | { type: 'server-found'; conversationId: string; url: string }
  | { type: 'terminals'; conversationId: string; terminals: TerminalInfo[] }
  | { type: 'term-data'; terminalId: string; data: string; end: number }
  | { type: 'term-exit'; terminalId: string }
  | { type: 'agent-info'; commands: SlashCommand[]; models: ModelOption[] }
  /** Claude has started on the message you're writing, or what it had done was used or thrown away. */
  | { type: 'ahead'; conversationId: string; on: boolean };

/** Why Claude hasn't started on a message early: your own hooks would run, Claude Code is too old, or it's just not the moment. */
export type EarlyStart = 'started' | 'hooks' | 'unknown' | 'no';

/** An open terminal, named after its shell: "zsh", then "zsh 2". */
export interface TerminalInfo { id: string; name: string }

/**
 * What a terminal has printed so far. `end` counts every character ever printed,
 * so output that arrives while this is in flight is neither lost nor shown twice.
 */
export interface TermHistory { text: string; end: number }

export interface Health { claude: { path: string; version: string } | null; chatgpt: { path: string; version: string } | null; platform: string }

// ── Interface → engine ───────────────────────────────────────────────────────

export interface Engine {
  health(): Promise<Health>;
  list(): Promise<Conversation[]>;
  items(id: string): Promise<Item[]>;
  create(cwd: string): Promise<Conversation>;
  remove(id: string): Promise<void>;
  rename(id: string, title: string): Promise<void>;
  /** Gives its whole project a color, so every conversation there. */
  setColor(id: string, color: number): Promise<void>;
  markRead(id: string): Promise<void>;
  /** You look like you're about to say something here, so have Claude Code started by the time you do. */
  getReady(id: string): Promise<void>;
  /** Start on a message before it's sent. Until then Claude can only look at files. An empty one throws away what was started. */
  thinkAhead(id: string, text: string): Promise<EarlyStart>;
  send(id: string, text: string, uploads: Upload[]): Promise<void>;
  stop(id: string): Promise<void>;
  answer(id: string, askId: string, decision: Decision): Promise<void>;
  setTrust(id: string, trust: Trust): Promise<void>;
  setModel(id: string, model: string): Promise<void>;
  setEffort(id: string, effort: Effort): Promise<void>;
  agentInfo(): Promise<{ commands: SlashCommand[]; models: ModelOption[] }>;
  findFiles(id: string, query: string): Promise<string[]>;
  changes(id: string): Promise<Changes>;
  startTracking(id: string): Promise<void>;
  discard(id: string, path: string): Promise<void>;
  commit(id: string, message: string, paths: string[]): Promise<void>;
  /** A conversation's terminals, always at least one, and the shells a new one can use. */
  termList(id: string): Promise<{ terminals: TerminalInfo[]; shells: string[] }>;
  /** Add a terminal, with your usual shell unless you name another. `run` is typed for you once it starts. */
  termNew(id: string, options?: { shell?: string; run?: string }): Promise<TerminalInfo>;
  termOpen(id: string, terminalId: string, cols: number, rows: number): Promise<TermHistory>;
  termInput(terminalId: string, data: string): Promise<void>;
  termResize(terminalId: string, cols: number, rows: number): Promise<void>;
  termClose(terminalId: string): Promise<void>;
}

export const ENGINE_METHODS = [
  'health', 'list', 'items', 'create', 'remove', 'rename', 'setColor', 'markRead', 'getReady', 'thinkAhead', 'send', 'stop', 'answer',
  'setTrust', 'setModel', 'setEffort', 'agentInfo', 'findFiles', 'changes', 'startTracking', 'discard', 'commit',
  'termList', 'termNew', 'termOpen', 'termInput', 'termResize', 'termClose',
] as const satisfies readonly (keyof Engine)[];

/** Light, dark, or whatever the Mac is set to. */
export type Theme = 'system' | 'light' | 'dark';
export const THEMES: readonly Theme[] = ['system', 'light', 'dark'];

/** Things only the desktop shell can do. */
export interface Shell {
  /** Choose a project to work on, or a folder to add to the conversation. */
  pickFolder(purpose?: 'project' | 'add'): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  /** Photograph part of the window. Null where unsupported. */
  capture(rect: { x: number; y: number; width: number; height: number }): Promise<string | null>;
  pathForFile(file: File): string;
  /** Says whether that makes it dark. */
  setTheme(theme: Theme): Promise<boolean>;
  /** Asks for the microphone the first time. False if the answer was, or is still, no. */
  allowMicrophone(): Promise<boolean>;
  /** Get speech to text ready while you're talking. The first time, that means downloading its model. */
  readySpeech(): Promise<void>;
  /** How much of the model has arrived, from 0 to 1, or null when it isn't being downloaded. */
  speechProgress(): Promise<number | null>;
  /** Write down what was said. The sound is 16,000 numbers a second, and never leaves the Mac. */
  writeDown(audio: Float32Array): Promise<string>;
  canSetTheme: boolean;
  canCapture: boolean;
  canDictate: boolean;
}

export interface Bridge { engine: Engine; shell: Shell; onEvent(fn: (e: EngineEvent) => void): () => void }
