/**
 * Publishes a background Claude session's open dialog (permission prompt, AskUserQuestion,
 * ExitPlanMode) as a Happy permission request, and answers it from the phone by pressing keys in
 * a hidden `claude attach` terminal.
 *
 * `tick` watches the session: while it is `waiting` it reads the attach screen and publishes the
 * dialog as `agentState.requests[key]`. The key is the transcript `tool_use` id when the
 * transcript holds an unanswered call that matches the screen, else
 * `screen:<dialogFingerprint>:<unique>`, where the suffix is new for every occurrence so that an
 * identical dialog asked again is a new card (Claude Code 2.1.319 often writes AskUserQuestion
 * and some Write/Edit calls only after they are answered). When the call does reach the
 * transcript while its `screen:` request is open, the request moves to the `tool_use` id (same
 * `createdAt`) and the old key is completed as `canceled` / `moved-to-tool-call`, which the app
 * hides, so one dialog stays one card. When the dialog goes away, the request is completed from the transcript's
 * `tool_result`, so an answer given on the Mac shows on the phone as approved or denied.
 *
 * `answer` types the phone's answer only when it is provably the same dialog:
 *   ① the session is still `waiting`;
 *   ② the dialog fingerprint equals the one stored when the request was made, and for a
 *      transcript-keyed request the pending `tool_use` id is still that id;
 *   ③ the screen shows a dialog of the request's kind (permission / question / plan);
 *   ④ the dialog is about that call: `screenMatchesPending` for a transcript-keyed request, or the
 *      dialog read off the screen again equal to the card the phone was shown for `screen:` keys.
 * Then each key is pressed on its own, `DIALOG_KEY_GAP_MS` apart. If any check fails or the
 * answer has no key mapping (free text, unknown dialog), nothing is pressed and the request is
 * completed as `canceled` with `reason: 'answer-on-mac'`.
 * Before every key after the first the screen is read again: the session must still be waiting
 * on a dialog of the same kind (for questions, the same tab names), and the committing key must
 * see its screen (the review screen before a question's final `1`; before a plan rejection's
 * Enter, option 3 focused showing the typed feedback, or the empty placeholder when there is no
 * reason). Otherwise no further key is pressed and the request is completed as `canceled` with
 * `reason: 'typing-failed'`.
 *
 * When the Mac user has the session open in their own cmux pane (`openUserTerminal`), `tick` reads
 * that pane's screen (the hidden terminal when it cannot be read) and `answer` runs the same checks
 * and keys there first. If the pane fails the checks, cannot type a step, or fails before the first
 * key, the hidden terminal repeats the checks from scratch; a failure after a key was pressed is
 * final (`typing-failed`), never retried elsewhere. The pane and the hidden terminal may be
 * different widths, which is why the fingerprint ignores line breaks. The mirror hands out a pane
 * whose `screen` throws unless it names this session (and whose keys are refused until such a
 * read), so a pane showing another session is read as "no pane" at the first read and stops the
 * answer at any later re-read. The hidden terminal is not opened for an answer once the session is
 * no longer `waiting` (gate ① reads the same status file for both).
 *
 * `tick` and `answer` run one at a time. Each opens its own terminal and closes it in `finally`
 * (close errors swallowed), so a caller may serialise terminal use around them.
 */

import { isDeepStrictEqual } from 'node:util';
import type { AgentState } from '@/api/types';
import type { PermissionResponse } from '@/claude/utils/permissionHandler';
import type { AttachKey, AttachTerminal } from './attachTerminal';
import { cmuxTypable } from './cmuxTerminal';
import {
    classifyScreen,
    DIALOG_KEY_GAP_MS,
    dialogFingerprint,
    isSubagentDialog,
    keysForPermission,
    keysForPlan,
    keysForQuestion,
    PLAN_FEEDBACK,
    readDialogFromScreen,
    readDialogProgress,
    screenMatchesPending,
    screenMatchesSubagentPending,
    type DialogKind,
    type DialogProgress,
} from './dialogs';
import { findPendingToolUse, findPendingToolUses, findToolUseOutcome, type PendingToolUse, type ToolUseOutcome } from './transcript';
import type { ClaudeAgentStatus } from './types';

/**
 * One subagent's transcript (`<session>/subagents/agent-<id>.jsonl`), parsed: its last lines
 * (enough for the pending call and its result), and `parsed`, how many lines were parsed in all
 * (grows with every new line; `entries.length` when left out).
 */
export type SubagentTranscript = { id: string; entries: unknown[]; parsed?: number };

export type PermissionBridgeDeps = {
    readStatus(): ClaudeAgentStatus | null;
    readEntries(): unknown[];
    /**
     * The session's subagent transcripts. A dialog a subagent asks (`· from the … agent`) is
     * answerable from the phone only when exactly one of them holds an unanswered call that the
     * dialog shows. Read while the session waits and while such a request is open, so it must be
     * cheap to call again (parse only what was appended). Without it subagent dialogs stay
     * "answer on the Mac".
     */
    readSubagentEntries?(): SubagentTranscript[];
    openTerminal(): Promise<AttachTerminal>;
    /**
     * Opens the Mac user's own pane running `claude attach` (cmux), or resolves null when there is
     * none. Read by `tick` and tried first by `answer`; it must be closed before `openTerminal`
     * is called (they may share one lock). Without it everything goes through `openTerminal`.
     */
    openUserTerminal?(): Promise<AttachTerminal | null>;
    /** Told which terminal an answer was typed on, for the debug log. */
    onRoute?(use: 'answer', route: 'cmux' | 'tmux'): void;
    updateAgentState(update: (s: AgentState) => AgentState): void;
    notifyPermission(tool: string): void;
    now(): number;
    /**
     * The agent's launch cwd. Dialogs show paths relative to Claude's current cwd, which is read
     * from the transcript; this is the fallback when no transcript entry carries one.
     */
    cwd: string;
    /** Pause between key presses. Injectable for tests; defaults to a timer. */
    sleep?: (ms: number) => Promise<void>;
};

export type PermissionBridge = {
    tick(): Promise<void>;
    /**
     * `'typed'` once a key was pressed, `'refused'` when nothing was. Never throws. If pressing
     * fails after the first key, the request is completed as `canceled` with
     * `reason: 'typing-failed'` and `'typed'` is returned: the dialog may be half answered, so the
     * card must not be answerable again.
     */
    answer(response: PermissionResponse): Promise<'typed' | 'refused'>;
};

type Completion = {
    status: 'canceled' | 'denied' | 'approved';
    decision?: 'approved' | 'denied';
    reason?: string;
    mode?: PermissionResponse['mode'];
};

type OpenRequest = {
    key: string;
    tool: string;
    input: Record<string, unknown>;
    createdAt: number;
    /** The transcript `tool_use` id of a transcript-keyed request, null for `screen:` keys. */
    toolUseId: string | null;
    /** The subagent whose transcript holds `toolUseId`, null for the main transcript (and `screen:` keys). */
    subagentId: string | null;
    /** The dialog is one a subagent asks (`· from the … agent`), whatever the key. */
    subagentDialog: boolean;
    /** Lines parsed per subagent transcript when the request was made: a Mac answer to a `screen:` request is looked for after them. */
    subagentParsed: Record<string, number>;
    /** The screen the request was made from. */
    screen: string;
    fingerprint: string;
    /** Transcript length when the request was made: a Mac answer to a `screen:` request is looked for after it. */
    transcriptLength: number;
    /** Ticks in a row, none of them while the session was busy, that found the dialog gone but no outcome. */
    misses: number;
    /** A phone answer was refused: it stays completed as `answer-on-mac`, unless the Mac answer shows up. */
    refused: boolean;
};

/**
 * One key or one typed text. Every step after the first runs only when the screen re-read just
 * before it still shows the same dialog (see `answer`) and, when set, passes `expect`.
 */
type Step = ({ key: AttachKey } | { text: string }) & { expect?: (progress: DialogProgress) => boolean };

/** An unanswered call a dialog is about, and the subagent whose transcript holds it (null: the session's own). */
type Call = { pending: PendingToolUse; subagentId: string | null };

/** Ticks without an outcome before a request whose dialog is gone is canceled. */
const MAX_MISSES = 5;
/**
 * The same for a subagent's call. The session's own status says nothing about a background
 * subagent: after an approval on the Mac its tool may run for minutes with the session idle, and
 * the `tool_result` (the approval) is written only when it finishes.
 */
const MAX_SUBAGENT_MISSES = 600;
const ANSWER_ON_MAC = 'answer-on-mac';
const TYPING_FAILED = 'typing-failed';
/** A `screen:` request whose call reached the transcript while its dialog was open: it now lives under the `tool_use` id. */
const MOVED_TO_TOOL_CALL = 'moved-to-tool-call';
const ANSWERABLE: readonly DialogKind[] = ['permission', 'question', 'plan'];

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The dialog kind a tool is asked about in; `none` for `Unknown`, which never matches. */
function kindOfTool(tool: string): DialogKind {
    switch (tool) {
        case 'AskUserQuestion':
            return 'question';
        case 'ExitPlanMode':
            return 'plan';
        case 'Unknown':
            return 'none';
        default:
            return 'permission';
    }
}

/** Every `tool_use` block in `entries`, with the cwd of the line that carries it. */
function toolUsesOf(entries: unknown[]): Array<{ toolUse: PendingToolUse; cwd: string | null }> {
    return entries.flatMap((entry) => {
        if (!isRecord(entry) || entry.type !== 'assistant' || !isRecord(entry.message) || !Array.isArray(entry.message.content)) {
            return [];
        }
        const cwd = typeof entry.cwd === 'string' && entry.cwd.length > 0 ? entry.cwd : null;
        return entry.message.content
            .filter((block): block is Record<string, unknown> => isRecord(block) && block.type === 'tool_use' && typeof block.id === 'string')
            .map((block) => ({
                toolUse: {
                    id: block.id as string,
                    name: typeof block.name === 'string' ? block.name : '',
                    input: isRecord(block.input) ? block.input : {},
                },
                cwd,
            }));
    });
}

/**
 * Claude's cwd for the call `toolUseId`: the `cwd` of the transcript line carrying it, else of the
 * latest line that has one, else `fallback`.
 */
function cwdFor(entries: unknown[], toolUseId: string | null, fallback: string): string {
    const carrying = toolUseId === null ? undefined : toolUsesOf(entries).find(({ toolUse }) => toolUse.id === toolUseId)?.cwd;
    if (typeof carrying === 'string') {
        return carrying;
    }
    const latest = [...entries].reverse().find((entry) => isRecord(entry) && typeof entry.cwd === 'string' && entry.cwd.length > 0);
    return isRecord(latest) && typeof latest.cwd === 'string' ? latest.cwd : fallback;
}

function answersOf(response: PermissionResponse): Record<string, string> | null {
    const answers = response.updatedInput?.answers;
    return isRecord(answers) && Object.values(answers).every((value) => typeof value === 'string')
        ? (answers as Record<string, string>)
        : null;
}

async function closeQuietly(terminal: AttachTerminal): Promise<void> {
    try {
        await terminal.close();
    } catch {
        // The answer is decided by the keys, not by closing the terminal.
    }
}

export function createPermissionBridge(deps: PermissionBridgeDeps): PermissionBridge {
    const sleep = deps.sleep ?? defaultSleep;
    const open = new Map<string, OpenRequest>();
    /** Transcript length when each transcript key was completed: it is published again only after the call is gone from the pending list. */
    const completedAt = new Map<string, number>();
    /** The last completed `screen:` request per dialog fingerprint: that dialog is published again only after the transcript grew. */
    const completedScreens = new Map<string, { key: string; transcriptLength: number }>();
    /** Distinguishes two `screen:` requests made in the same millisecond. */
    let screenRequests = 0;
    /** Old `screen:` key → transcript key, for a phone answer sent to a card before it moved. */
    const movedKeys = new Map<string, string>();
    /**
     * The last screen read while waiting: skipped while the same request is open and `seenFor` it
     * is unchanged.
     */
    let lastSeen: { key: string; seen: string } | null = null;
    let queue: Promise<unknown> = Promise.resolve();

    function enqueue<T>(job: () => Promise<T>): Promise<T> {
        const run = queue.then(job, job);
        queue = run.catch(() => undefined);
        return run;
    }

    /** The subagent transcripts, or [] without a reader or when it fails. */
    function readSubagents(): SubagentTranscript[] {
        try {
            return deps.readSubagentEntries?.() ?? [];
        } catch {
            return [];
        }
    }

    /**
     * What must change before the screen is read again while `request` stays open: the session's
     * transcript length, and for a subagent dialog also the unanswered calls of every subagent (a
     * new dialog, from any subagent, comes with a new call). Lines other subagents keep writing
     * meanwhile do not count: each read opens a hidden `claude attach`.
     */
    function seenFor(request: OpenRequest, entries: unknown[], subagents: SubagentTranscript[]): string {
        if (!request.subagentDialog) {
            return String(entries.length);
        }
        const pending = subagents.flatMap((subagent) => findPendingToolUses(subagent.entries).map((call) => `${subagent.id}:${call.id}`));
        return `${entries.length}|${pending.join(',')}`;
    }

    /** The entries holding the request's call: its subagent's transcript ([] once gone), else the session's. */
    function entriesFor(request: OpenRequest, entries: unknown[], subagents: SubagentTranscript[]): unknown[] {
        return request.subagentId === null
            ? entries
            : (subagents.find((subagent) => subagent.id === request.subagentId)?.entries ?? []);
    }

    /**
     * The unanswered call the dialog on `screen` is about: the session's pending call when the
     * dialog matches it (`screenMatchesPending`), else the one unanswered call, among those of
     * every subagent's last message (parallel calls are asked one at a time, not last first),
     * that a subagent dialog matches (`screenMatchesSubagentPending`). Two matching calls (the
     * same command asked twice) are not provably one call: null.
     */
    function callOnScreen(screen: string, entries: unknown[], subagents: SubagentTranscript[]): Call | null {
        const pending = findPendingToolUse(entries);
        if (pending !== null && screenMatchesPending(screen, pending, cwdFor(entries, pending.id, deps.cwd))) {
            return { pending, subagentId: null };
        }
        const hits = subagents.flatMap((subagent): Call[] =>
            findPendingToolUses(subagent.entries)
                .filter((asked) => screenMatchesSubagentPending(screen, asked, cwdFor(subagent.entries, asked.id, deps.cwd)))
                .map((asked) => ({ pending: asked, subagentId: subagent.id })),
        );
        return hits.length === 1 ? hits[0] : null;
    }

    function markCompleted(request: OpenRequest, transcriptLength: number): void {
        completedAt.set(request.key, transcriptLength);
        if (request.toolUseId === null) {
            completedScreens.set(request.fingerprint, { key: request.key, transcriptLength });
        }
    }

    /** Moves `request` from `requests` to `completedRequests` with `completion`. */
    function complete(request: OpenRequest, completion: Completion, transcriptLength: number): void {
        open.delete(request.key);
        markCompleted(request, transcriptLength);
        deps.updateAgentState((state) => {
            const requests = { ...state.requests };
            delete requests[request.key];
            return {
                ...state,
                requests,
                completedRequests: {
                    ...state.completedRequests,
                    [request.key]: {
                        tool: request.tool,
                        arguments: request.input,
                        createdAt: request.createdAt,
                        completedAt: deps.now(),
                        ...completion,
                        ...(request.toolUseId === null ? {} : { toolUseId: request.toolUseId }),
                    },
                },
            };
        });
    }

    function refuse(request: OpenRequest): 'refused' {
        request.refused = true;
        deps.updateAgentState((state) => {
            const requests = { ...state.requests };
            delete requests[request.key];
            return {
                ...state,
                requests,
                completedRequests: {
                    ...state.completedRequests,
                    [request.key]: {
                        tool: request.tool,
                        arguments: request.input,
                        createdAt: request.createdAt,
                        completedAt: deps.now(),
                        status: 'canceled',
                        reason: ANSWER_ON_MAC,
                        ...(request.toolUseId === null ? {} : { toolUseId: request.toolUseId }),
                    },
                },
            };
        });
        return 'refused';
    }

    /** How the request's call was answered, from the transcript; null while it has no result. */
    function outcomeOf(request: OpenRequest, entries: unknown[], subagents: SubagentTranscript[]): ToolUseOutcome | null {
        if (request.toolUseId !== null) {
            return findToolUseOutcome(entriesFor(request, entries, subagents), request.toolUseId);
        }
        if (!request.subagentDialog) {
            const later = toolUsesOf(entries.slice(request.transcriptLength)).find(({ toolUse, cwd }) =>
                screenMatchesPending(request.screen, toolUse, cwd ?? cwdFor(entries, null, deps.cwd)),
            );
            return later === undefined ? null : findToolUseOutcome(entries, later.toolUse.id);
        }
        // A subagent dialog: a call it shows, in any subagent transcript, whose result was written
        // after the request was made (the call itself may be older, e.g. when two subagents asked
        // the same thing, or written only after the answer).
        for (const subagent of subagents) {
            const parsed = subagent.parsed ?? subagent.entries.length;
            const grown = parsed - (request.subagentParsed[subagent.id] ?? 0);
            if (grown <= 0) {
                continue;
            }
            const fresh = subagent.entries.slice(Math.max(0, subagent.entries.length - grown));
            for (const { toolUse, cwd } of toolUsesOf(subagent.entries)) {
                const outcome = findToolUseOutcome(fresh, toolUse.id);
                if (outcome !== null && screenMatchesSubagentPending(request.screen, toolUse, cwd ?? cwdFor(subagent.entries, null, deps.cwd))) {
                    return outcome;
                }
            }
        }
        return null;
    }

    /**
     * The request's dialog is gone: complete it from the transcript, or cancel after `MAX_MISSES` tries.
     * A tick while the session is `busy` is not a miss: after an approval on the Mac the tool is
     * running and its `tool_result` is written only when it finishes, however long that takes.
     */
    function settle(request: OpenRequest, entries: unknown[], subagents: SubagentTranscript[], status: ClaudeAgentStatus | null): void {
        const outcome = outcomeOf(request, entries, subagents);
        if (outcome !== null) {
            complete(request, { status: outcome.decision, decision: outcome.decision }, entries.length);
            return;
        }
        if (status === 'busy') {
            return;
        }
        request.misses += 1;
        if (request.misses < (request.subagentDialog ? MAX_SUBAGENT_MISSES : MAX_MISSES)) {
            return;
        }
        if (request.refused) {
            // Already shown as "answer on the Mac"; keep that.
            open.delete(request.key);
            markCompleted(request, entries.length);
            return;
        }
        complete(request, { status: 'canceled' }, entries.length);
    }

    /**
     * Publishes the dialog on `screen` unless it is already open. Returns the key of the request
     * standing for it (open, or just completed and still drawn), or null when no answerable dialog
     * is shown.
     */
    function observe(screen: string, entries: unknown[], subagents: SubagentTranscript[]): string | null {
        const fingerprint = dialogFingerprint(screen);
        if (!ANSWERABLE.includes(classifyScreen(screen)) || fingerprint === null) {
            return null;
        }
        const call = callOnScreen(screen, entries, subagents);
        const matched = call !== null;
        const pending = call?.pending;
        const existing = [...open.values()].find((request) => request.fingerprint === fingerprint || (matched && request.toolUseId === pending?.id));
        if (existing !== undefined) {
            existing.misses = 0;
            const movable = matched && existing.toolUseId === null && !existing.refused && !open.has(call.pending.id) && !completedAt.has(call.pending.id);
            return movable ? moveToToolUse(existing, call) : existing.key;
        }
        const completedScreen = matched ? undefined : completedScreens.get(fingerprint);
        if (completedScreen !== undefined && entries.length <= completedScreen.transcriptLength) {
            // Answered already and Claude Code has not moved on: the same dialog is still drawn.
            return completedScreen.key;
        }
        const key = matched ? call.pending.id : `screen:${fingerprint}:${deps.now()}-${screenRequests++}`;
        if (matched && completedAt.has(key)) {
            // Answered already and the call is still pending: the same dialog is still drawn.
            return key;
        }
        const read = matched ? null : readDialogFromScreen(screen);
        const request: OpenRequest = {
            key,
            tool: matched ? call.pending.name : (read?.tool ?? 'Unknown'),
            input: matched ? call.pending.input : (read?.input ?? {}),
            createdAt: deps.now(),
            toolUseId: matched ? call.pending.id : null,
            subagentId: matched ? call.subagentId : null,
            subagentDialog: isSubagentDialog(screen),
            subagentParsed: Object.fromEntries(subagents.map((subagent) => [subagent.id, subagent.parsed ?? subagent.entries.length])),
            screen,
            fingerprint,
            transcriptLength: entries.length,
            misses: 0,
            refused: false,
        };
        open.set(key, request);
        deps.updateAgentState((state) => {
            if (state.requests?.[key] !== undefined) {
                return state;
            }
            const completedRequests = state.completedRequests;
            const keepCompleted = completedRequests === undefined || completedRequests[key] === undefined;
            const rest = { ...completedRequests };
            delete rest[key];
            return {
                ...state,
                requests: { ...state.requests, [key]: { tool: request.tool, arguments: request.input, createdAt: request.createdAt } },
                ...(keepCompleted ? {} : { completedRequests: rest }),
            };
        });
        deps.notifyPermission(request.tool);
        return key;
    }

    /**
     * The open `screen:` request's call was written to the transcript while its dialog is still
     * drawn: re-key it to the `tool_use` id (keeping `createdAt`, so the card keeps its place) and
     * complete the old key as `canceled` with `MOVED_TO_TOOL_CALL`. Otherwise the app shows two
     * cards for one dialog, the `screen:` card and the transcript row with no request on it. The
     * old key carries no `toolUseId`, so the app does not fold it into the transcript row. No new
     * notification: it is the same dialog.
     */
    function moveToToolUse(request: OpenRequest, call: Call): string {
        const { pending, subagentId } = call;
        const oldKey = request.key;
        const moved: OpenRequest = { ...request, key: pending.id, tool: pending.name, input: pending.input, toolUseId: pending.id, subagentId };
        open.delete(oldKey);
        open.set(moved.key, moved);
        movedKeys.set(oldKey, moved.key);
        deps.updateAgentState((state) => {
            const requests = { ...state.requests };
            delete requests[oldKey];
            return {
                ...state,
                requests: { ...requests, [moved.key]: { tool: moved.tool, arguments: moved.input, createdAt: moved.createdAt } },
                completedRequests: {
                    ...state.completedRequests,
                    [oldKey]: {
                        tool: request.tool,
                        arguments: request.input,
                        createdAt: request.createdAt,
                        completedAt: deps.now(),
                        status: 'canceled',
                        reason: MOVED_TO_TOOL_CALL,
                    },
                },
            };
        });
        return moved.key;
    }

    /** The user's pane, or null when there is none or it cannot be opened. */
    async function openUser(): Promise<AttachTerminal | null> {
        try {
            return (await deps.openUserTerminal?.()) ?? null;
        } catch {
            return null;
        }
    }

    /** Reads `terminal`'s screen and closes it; null when it cannot be read. */
    async function readScreenOn(terminal: AttachTerminal): Promise<string | null> {
        try {
            return await terminal.screen();
        } catch {
            return null;
        } finally {
            await closeQuietly(terminal);
        }
    }

    /** The screen of the user's pane, else of a hidden terminal; null when neither can be read. */
    async function readScreen(): Promise<string | null> {
        const user = await openUser();
        const fromUser = user === null ? null : await readScreenOn(user);
        if (fromUser !== null) {
            return fromUser;
        }
        try {
            return await readScreenOn(await deps.openTerminal());
        } catch {
            return null;
        }
    }

    async function tick(): Promise<void> {
        const status = deps.readStatus();
        const entries = deps.readEntries();
        const subagents = status === 'waiting' || [...open.values()].some((request) => request.subagentDialog) ? readSubagents() : [];
        let shown: string | null = null;
        if (status === 'waiting') {
            const last = lastSeen === null ? undefined : open.get(lastSeen.key);
            if (last !== undefined && lastSeen?.seen === seenFor(last, entries, subagents)) {
                // Same open request, nothing written since: the dialog has not changed.
                return;
            }
            const screen = await readScreen();
            if (screen === null) {
                // Cannot see the dialog: leave every request as it is.
                return;
            }
            shown = observe(screen, entries, subagents);
            const request = shown === null ? undefined : open.get(shown);
            lastSeen = shown === null || request === undefined ? null : { key: shown, seen: seenFor(request, entries, subagents) };
        } else {
            lastSeen = null;
        }
        for (const request of [...open.values()]) {
            if (request.key !== shown) {
                settle(request, entries, subagents, status);
            }
        }
    }

    /** The keys that answer `request` on `screen`, or null when any gate fails or nothing maps. */
    function stepsFor(request: OpenRequest, response: PermissionResponse, screen: string, entries: unknown[], subagents: SubagentTranscript[]): Step[] | null {
        const kind = classifyScreen(screen);
        if (deps.readStatus() !== 'waiting' || dialogFingerprint(screen) !== request.fingerprint || kind !== kindOfTool(request.tool)) {
            return null;
        }
        if (request.toolUseId !== null) {
            // The call must still be the pending one of the transcript that holds it, and the
            // dialog a main dialog for a main call, a subagent dialog for a subagent's call.
            const source = entriesFor(request, entries, subagents);
            const pending = request.subagentId === null
                ? findPendingToolUse(source)
                : (findPendingToolUses(source).find((asked) => asked.id === request.toolUseId) ?? null);
            const matches = request.subagentId === null ? screenMatchesPending : screenMatchesSubagentPending;
            if (pending?.id !== request.toolUseId || !matches(screen, pending, cwdFor(source, pending.id, deps.cwd))) {
                return null;
            }
        } else if (!isDeepStrictEqual(readDialogFromScreen(screen), { tool: request.tool, input: request.input })) {
            return null;
        }
        const keys = (list: AttachKey[] | null): Step[] | null => (list === null ? null : list.map((key) => ({ key })));
        switch (kind) {
            case 'permission': {
                const digits = keysForPermission(response.approved, screen);
                // Approval is option 1 ("Yes") only, never an "and don't ask again" option.
                if (response.approved && !isDeepStrictEqual(digits, [{ digit: 1 }])) {
                    return null;
                }
                return keys(digits);
            }
            case 'question': {
                if (!response.approved) {
                    return keys(['escape']);
                }
                const answers = answersOf(response);
                const list = answers === null ? null : keysForQuestion(request.input, answers);
                // Several keys always end with `1` on the review screen, which submits every answer.
                return list === null
                    ? null
                    : list.map((key, index) => (index > 0 && index === list.length - 1 ? { key, expect: (p: DialogProgress) => p.review } : { key }));
            }
            case 'plan': {
                const plan = keysForPlan(response.approved, response.mode, response.reason);
                if (response.approved) {
                    return keys(plan.keys);
                }
                // A rejection without a reason (the phone clients send none) is 3 then Enter
                // (measured outcome). Enter only once option 3 is focused with its hint and still
                // shows the empty placeholder: on option 1 Enter would approve, and text the Mac
                // user typed into option 3 must not be submitted.
                const feedback = plan.thenType;
                if (feedback === undefined) {
                    return plan.keys.map((key, index) => (index === 0 ? { key } : { key, expect: (p: DialogProgress) => p.planFeedback === PLAN_FEEDBACK }));
                }
                // Text goes in only once option 3 is focused with its feedback hint (typed digits
                // on any other screen could pick an option), and Enter only once option 3 shows
                // exactly the typed feedback (measured: `plan-feedback-typed`).
                return [
                    ...plan.keys.map((key) => ({ key })),
                    { text: feedback, expect: (p: DialogProgress) => p.planFeedback !== null },
                    ...(plan.thenPress ?? []).map((key) => ({
                        key,
                        expect: (p: DialogProgress) => p.planFeedback !== null && p.planFeedback.replace(/\s+/g, '') === feedback.replace(/\s+/g, ''),
                    })),
                ];
            }
            default:
                return null;
        }
    }

    /**
     * Types the answer on `terminal` and closes it. `'fallback'` (only when `fallbackAllowed`, i.e.
     * on the user's pane) means nothing was pressed and the hidden terminal should be tried: the
     * screen did not pass the checks, a step cannot be typed through cmux, or cmux failed before
     * the first key. Once a key was pressed the result is final: `'typed'`, with the request
     * canceled if it broke. On the hidden terminal a failure before the first key refuses.
     */
    async function answerOn(terminal: AttachTerminal, request: OpenRequest, response: PermissionResponse, fallbackAllowed: boolean): Promise<'typed' | 'refused' | 'fallback'> {
        let entries: unknown[] = [];
        let pressed = false;
        const notTyped = (): 'refused' | 'fallback' => (fallbackAllowed ? 'fallback' : refuse(request));
        try {
            const screen = await terminal.screen();
            entries = deps.readEntries();
            const subagents = request.subagentId === null ? [] : readSubagents();
            const steps = stepsFor(request, response, screen, entries, subagents);
            if (steps === null || steps.length === 0) {
                return notTyped();
            }
            if (fallbackAllowed && steps.some((step) => 'text' in step && !cmuxTypable(step.text))) {
                return 'fallback';
            }
            const initial = readDialogProgress(screen);
            for (const step of steps) {
                if (pressed) {
                    await sleep(DIALOG_KEY_GAP_MS);
                    // Re-read before every later key: still waiting, the same kind of dialog (the
                    // same question set), and the screen this key is meant for.
                    const now = readDialogProgress(await terminal.screen());
                    const same = deps.readStatus() === 'waiting' && now.kind === initial.kind && now.tabs === initial.tabs;
                    if (!same || (step.expect !== undefined && !step.expect(now))) {
                        complete(request, { status: 'canceled', reason: TYPING_FAILED }, entries.length);
                        return 'typed';
                    }
                }
                if ('key' in step) {
                    await terminal.press([step.key]);
                } else {
                    await terminal.typeText(step.text);
                }
                pressed = true;
            }
            const decision = response.approved ? 'approved' : 'denied';
            complete(request, {
                status: decision,
                decision,
                ...(response.reason === undefined ? {} : { reason: response.reason }),
                ...(response.mode === undefined ? {} : { mode: response.mode }),
            }, entries.length);
            return 'typed';
        } catch {
            if (!pressed) {
                return notTyped();
            }
            complete(request, { status: 'canceled', reason: TYPING_FAILED }, entries.length);
            return 'typed';
        } finally {
            await closeQuietly(terminal);
        }
    }

    async function answer(response: PermissionResponse): Promise<'typed' | 'refused'> {
        const request = open.get(response.id) ?? open.get(movedKeys.get(response.id) ?? '');
        if (request === undefined || request.refused) {
            return 'refused';
        }
        const user = await openUser();
        if (user !== null) {
            const result = await answerOn(user, request, response, true);
            if (result !== 'fallback') {
                deps.onRoute?.('answer', 'cmux');
                return result;
            }
        }
        if (deps.readStatus() !== 'waiting') {
            // Gate ① reads the same status file for both terminals: opening tmux could only refuse,
            // and attaching it may redraw the user's pane.
            return refuse(request);
        }
        deps.onRoute?.('answer', 'tmux');
        let terminal: AttachTerminal;
        try {
            terminal = await deps.openTerminal();
        } catch {
            return refuse(request);
        }
        // The hidden terminal never falls back, so the result is `typed` or `refused`.
        const result = await answerOn(terminal, request, response, false);
        return result === 'typed' ? 'typed' : 'refused';
    }

    return {
        tick: () => enqueue(tick),
        answer: (response) => enqueue(() => answer(response)).catch((): 'refused' => 'refused'),
    };
}
