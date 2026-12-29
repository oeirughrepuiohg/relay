import type { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { useGT } from "gt-react";
import * as React from "react";
import { toolCallDiff } from "../../lib/toolCallDiff";
import { useCheckpointDiff, useTurnItemDetail } from "../../state/queries";
import type { TurnDiffSummary } from "../../types";
import type { MessagesTimelineProps } from "./MessagesTimeline";
import { TimelineRowCtx } from "./timelineRowContext";
import type { WorkEntryRowProps } from "./TimelineWorkEntryRow";

type FileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
type ProjectedFileChange = OrchestrationV2ProjectedTurnItem & { readonly item: FileChange };

interface LineCounts {
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
}

/** One file of one completed edit. */
interface Edit extends LineCounts {
  readonly path: string;
  readonly projected: ProjectedFileChange;
  /** The file's place in the edit's list of changes. */
  readonly index: number;
}

/** A file in a turn's summary. `turn` is set when a checkpoint holds its patch. */
interface CardFile extends LineCounts {
  readonly path: string;
  readonly turn?: number;
  readonly history: ReadonlyArray<Edit>;
}

interface SavedFile {
  readonly path: string;
  readonly turn: number;
}

interface Card {
  readonly files: ReadonlyArray<CardFile>;
  readonly cumulative: boolean;
}

interface CardsByMessage {
  readonly cards: ReadonlyMap<MessageId, Card>;
  readonly turns: ReadonlyMap<RunId, number>;
  /** How often a run edited a file, by `editCountKey`. */
  readonly editCounts: ReadonlyMap<string, number>;
}

type EditInput = Pick<
  MessagesTimelineProps,
  "timelineEntries" | "turnDiffSummaries" | "workspaceRoot"
> & { readonly runningRunId?: MessagesTimelineProps["runningRunId"] | undefined };

const Cards = React.createContext<(CardsByMessage & { readonly opened: Set<MessageId> }) | null>(
  null,
);

function isFileChange(
  projected: OrchestrationV2ProjectedTurnItem,
): projected is ProjectedFileChange {
  return projected.item.type === "file_change";
}

function editCountKey(runId: RunId | null, path: string) {
  return `${runId}\0${path}`;
}

// A longer summary shows this many files until opened. One extra file is not worth a click.
const SHOWN_FILES = 5;

function counts(diff: string | undefined): LineCounts {
  if (!diff) return {};
  let additions = 0,
    deletions = 0,
    inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ") || line.startsWith("Index: ")) inHunk = false;
    if (line.startsWith("@@ ")) inHunk = true;
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return inHunk ? { additions, deletions } : {};
}

function splitPatches(diff: string | undefined) {
  return diff?.split(/(?=^(?:diff --git |Index: ))/m).filter((part) => part.trim().length > 0);
}

function cleanDiffPath(raw: string) {
  return raw
    .split("\t")[0]!
    .replace(/^"|"$/g, "")
    .replaceAll("\\", "/")
    .replace(/^[ab]\//, "")
    .replace(/^\.\//, "")
    .trimEnd();
}

function patchMatchesPath(part: string, path: string, exactOnly: boolean) {
  const targetPath = path.replaceAll("\\", "/").replace(/^\.\//, "").trimEnd();
  const header = part.split(/^@@ /m, 1)[0]!;
  const renamed = header.match(/^rename to (.+)$/m)?.[1];
  if (renamed) {
    const clean = cleanDiffPath(renamed);
    return exactOnly
      ? clean === targetPath
      : clean === targetPath ||
          clean.endsWith("/" + targetPath) ||
          targetPath.endsWith("/" + clean);
  }
  const indexed = header.match(/^Index: (.+)$/m)?.[1];
  if (indexed) {
    const clean = cleanDiffPath(indexed);
    if (
      clean === targetPath ||
      (!exactOnly && (clean.endsWith("/" + targetPath) || targetPath.endsWith("/" + clean)))
    ) {
      return true;
    }
  }
  const target = header.match(/^\+\+\+ (.+)$/m)?.[1];
  const name = target && target !== "/dev/null" ? target : header.match(/^--- (.+)$/m)?.[1];
  if (name) {
    const clean = cleanDiffPath(name);
    if (clean === targetPath) return true;
    if (!exactOnly && (clean.endsWith("/" + targetPath) || targetPath.endsWith("/" + clean)))
      return true;
  }
  return header.startsWith("diff --git a/" + targetPath + " b/" + targetPath + "\n");
}

function findSavedPatch(data: OrchestrationGetTurnDiffResult | null, filePath: string) {
  const sources: ReadonlyArray<{ readonly diff: string; readonly relativePath?: string }> = data
    ?.repositories?.length
    ? data.repositories
    : [{ diff: data?.diff ?? "" }];
  const normalizedFile = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  for (const source of sources) {
    if (!source.diff) continue;
    const prefix = source.relativePath
      ? source.relativePath.replaceAll("\\", "/").replace(/\/$/, "") + "/"
      : "";
    if (prefix && prefix !== "./" && !normalizedFile.startsWith(prefix)) continue;
    const path = prefix && prefix !== "./" ? normalizedFile.slice(prefix.length) : normalizedFile;
    const parts = source.diff.split(/(?=^diff --git )/m).filter((part) => part.trim().length > 0);
    const exact = parts.find((part) => patchMatchesPath(part, path, true));
    if (exact) return exact;
    const suffix = parts.find((part) => patchMatchesPath(part, path, false));
    if (suffix) return suffix;
  }
  return null;
}

function synthesizeAddedFileDiff(path: string, text: string) {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  if (lines.length === 0) return `--- /dev/null\n+++ ${path}\n@@ -0,0 +0,0 @@`;
  return [
    "--- /dev/null",
    `+++ ${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => "+" + line),
  ].join("\n");
}

// Streaming replies replace the entries array while completed patches stay unchanged.
const cachedEdits = new WeakMap<
  ProjectedFileChange,
  { readonly root: string | undefined; readonly files: ReadonlyArray<Edit> }
>();
function edits(projected: ProjectedFileChange, root: string | undefined): ReadonlyArray<Edit> {
  const cached = cachedEdits.get(projected);
  if (cached && cached.root === root) return cached.files;
  const item = projected.item;
  const changes = item.changes?.length ? item.changes : [{ path: item.fileName }];
  const parts = splitPatches(item.diffStr);
  const files = changes.map(({ path }, index) => {
    const diff = parts?.length === changes.length ? parts[index] : undefined;
    const stats: LineCounts =
      changes.length === 1 && (item.additions != null || item.deletions != null)
        ? item
        : counts(diff);
    const normalized = path.replaceAll("\\", "/");
    const prefix = root ? root.replaceAll("\\", "/").replace(/\/$/, "") + "/" : null;
    const relative =
      prefix !== null && normalized.startsWith(prefix)
        ? normalized.slice(prefix.length)
        : normalized.replace(/^\.\//, "");
    return {
      path: relative,
      projected,
      index,
      additions: stats.additions,
      deletions: stats.deletions,
    };
  });
  cachedEdits.set(projected, { root, files });
  return files;
}

interface RunEdits {
  readonly files: Map<string, Array<Edit>>;
  message?: MessageId;
  checkpoint?: TurnDiffSummary;
}

function byMessage(props: EditInput): CardsByMessage {
  const runs = new Map<RunId, RunEdits>(),
    cards = new Map<MessageId, Card>(),
    turns = new Map<RunId, number>(),
    editCounts = new Map<string, number>();
  for (const entry of props.timelineEntries) {
    if (entry.kind !== "work" && entry.kind !== "message" && entry.kind !== "event") continue;
    const projected = entry.kind === "work" ? entry.entry.projectedItem : entry.projectedItem;
    const item = projected?.item;
    const ownRunId =
      entry.kind === "message"
        ? entry.message.runId
        : entry.kind === "work"
          ? entry.entry.runId
          : null;
    const id = item?.runId ?? ownRunId;
    if (!id) continue;
    const run: RunEdits = runs.get(id) ?? { files: new Map() };
    runs.set(id, run);
    if (projected && isFileChange(projected) && projected.item.status === "completed") {
      for (const edit of edits(projected, props.workspaceRoot)) {
        const history = run.files.get(edit.path);
        if (history) history.push(edit);
        else run.files.set(edit.path, [edit]);
        const key = editCountKey(id, edit.path);
        editCounts.set(key, (editCounts.get(key) ?? 0) + 1);
      }
    }
    if (
      entry.kind === "message" &&
      entry.message.role === "assistant" &&
      !entry.message.streaming &&
      !(
        item?.type === "assistant_message" &&
        (item.phase === "commentary" || item.delivery === "async")
      )
    )
      run.message = entry.message.id;
  }
  for (const checkpoint of props.turnDiffSummaries) {
    if (checkpoint.status !== "ready") continue;
    turns.set(checkpoint.runId, checkpoint.checkpointTurnCount);
    const run = runs.get(checkpoint.runId);
    if (run) run.checkpoint = checkpoint;
  }
  for (const [id, run] of runs) {
    if (id === props.runningRunId) continue;
    const message = run.checkpoint?.assistantMessageId ?? run.message;
    if (!message) continue;
    const net = run.checkpoint?.files.length ? run.checkpoint : null;
    const files: ReadonlyArray<CardFile> = net
      ? net.files.map((file) => ({
          ...file,
          turn: net.checkpointTurnCount,
          history: run.files.get(file.path) ?? [],
        }))
      : Array.from(run.files, ([path, history]) =>
          history.every((edit) => edit.additions != null || edit.deletions != null)
            ? {
                path,
                history,
                additions: history.reduce((sum, edit) => sum + (edit.additions ?? 0), 0),
                deletions: history.reduce((sum, edit) => sum + (edit.deletions ?? 0), 0),
              }
            : { path, history },
        );
    if (files.length)
      cards.set(message, {
        files,
        cumulative: !net && files.some((f) => f.history.length > 1),
      });
  }
  return { cards, turns, editCounts };
}

export function EditProvider({
  input,
  children,
}: {
  readonly input: EditInput;
  readonly children: React.ReactNode;
}) {
  const { timelineEntries, turnDiffSummaries, workspaceRoot, runningRunId } = input;
  const value = React.useMemo(
    () => byMessage({ timelineEntries, turnDiffSummaries, workspaceRoot, runningRunId }),
    [timelineEntries, turnDiffSummaries, workspaceRoot, runningRunId],
  );
  // Held here so an opened summary stays open when the virtualized timeline remounts its row.
  const [opened] = React.useState(() => new Set<MessageId>());
  return <Cards.Provider value={{ ...value, opened }}>{children}</Cards.Provider>;
}

function Stats({ file }: { readonly file: LineCounts }) {
  if (file.additions == null && file.deletions == null) return null;
  return (
    <span
      style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", marginInline: "0.2em" }}
    >
      <span className="text-diff-addition" aria-label={(file.additions ?? 0) + " additions"}>
        {"+" + (file.additions ?? 0)}
      </span>{" "}
      <span className="text-diff-deletion" aria-label={(file.deletions ?? 0) + " deletions"}>
        {"−" + (file.deletions ?? 0)}
      </span>
    </span>
  );
}

/** `fallbackTurn` is the checkpoint to show when the edit kept no patch: unset looks one up, null uses none. */
function Patch({ edit, fallbackTurn }: { readonly edit: Edit; readonly fallbackTurn?: null }) {
  const wireItem = edit.projected.item;
  const ctx = React.use(TimelineRowCtx);
  const editCards = React.use(Cards);
  const hasInline = Boolean(wireItem.diffStr || wireItem.oldStr != null || wireItem.newStr != null);
  const environmentId = ctx.activeThreadEnvironmentId ?? ctx.threadRef?.environmentId ?? null;
  const detail = useTurnItemDetail(
    !hasInline && environmentId
      ? {
          environmentId,
          threadId: edit.projected.sourceThreadId,
          itemId: edit.projected.sourceItemId,
          revision: turnItemDetailRevision(wireItem),
        }
      : null,
    ctx.turnItemSource?.detail,
  );
  const fetchedItem = detail.data?.item;
  const item = fetchedItem?.type === "file_change" ? fetchedItem : wireItem;
  const pending =
    !hasInline && environmentId !== null && fetchedItem === undefined && detail.isPending;
  const rendered = pending ? null : toolCallDiff(item, ctx.workspaceRoot ?? ctx.markdownCwd);
  const fullPatch = rendered?.patch;
  const changeCount = item.changes?.length || 1;
  let diff: string | null = null;
  if (fullPatch) {
    if (changeCount <= 1) {
      diff = fullPatch;
    } else {
      const parts = splitPatches(fullPatch);
      diff =
        (parts?.length === changeCount ? parts[edit.index] : null) ??
        parts?.find((part) => patchMatchesPath(part, edit.path, true)) ??
        parts?.find((part) => patchMatchesPath(part, edit.path, false)) ??
        null;
    }
  }
  const content = diff ? [] : (rendered?.content ?? []);
  const onlyContent = content.length === 1 ? content[0] : undefined;
  if (
    !diff &&
    onlyContent &&
    item.oldStr == null &&
    item.newStr != null &&
    (item.operation === "create" || item.changes?.[0]?.operation === "add")
  ) {
    diff = synthesizeAddedFileDiff(edit.path, onlyContent.text);
  }
  const { onOpenToolDiff } = ctx;
  const open = onOpenToolDiff && (
    <button
      type="button"
      className="text-primary hover:underline"
      onClick={() =>
        onOpenToolDiff({
          threadId: edit.projected.sourceThreadId,
          itemId: edit.projected.sourceItemId,
          revision: turnItemDetailRevision(wireItem),
        })
      }
    >
      Open diff
    </button>
  );
  if (pending) {
    return (
      <div style={BODY_STYLE}>
        <p role="status">Loading changes…</p>
        {open}
      </div>
    );
  }
  if (diff) return <Preview diff={diff} open={open} />;
  if (content.length > 0) return <Preview content={content} open={open} />;
  const savedTurn =
    fallbackTurn === undefined && wireItem.runId !== null
      ? editCards?.turns.get(wireItem.runId)
      : null;
  if (savedTurn != null && ctx.threadRef) {
    const multipleEdits =
      (editCards?.editCounts.get(editCountKey(wireItem.runId, edit.path)) ?? 0) > 1;
    return (
      <SavedPatch
        file={{ path: edit.path, turn: savedTurn }}
        note={multipleEdits ? "Turn diff" : null}
        openOnMiss={open}
      />
    );
  }
  return <Preview open={open} />;
}

/** The patches the edits themselves kept, without falling back to a checkpoint. */
function OwnPatches({ history }: { readonly history: ReadonlyArray<Edit> }) {
  return history.map((edit) => (
    <Patch key={edit.projected.sourceItemId + ":" + edit.index} edit={edit} fallbackTurn={null} />
  ));
}

function SavedPatch({
  file,
  note,
  openOnMiss,
  fallbackEdits,
}: {
  readonly file: SavedFile;
  readonly note?: string | null;
  readonly openOnMiss?: React.ReactNode;
  readonly fallbackEdits?: ReadonlyArray<Edit>;
}) {
  const ctx = React.use(TimelineRowCtx);
  const { threadRef } = ctx;
  const environmentId = ctx.activeThreadEnvironmentId ?? threadRef?.environmentId ?? null;
  const { data, error, isPending } = useCheckpointDiff({
    environmentId,
    threadId: threadRef?.threadId ?? null,
    fromTurnCount: Math.max(0, file.turn - 1),
    toTurnCount: file.turn,
    ignoreWhitespace: false,
  });
  if (!threadRef || error) {
    if (fallbackEdits?.length) return <OwnPatches history={fallbackEdits} />;
    return (
      <div style={BODY_STYLE}>
        <p role="alert">Could not load the saved changes.</p>
        {openOnMiss}
      </div>
    );
  }
  if (isPending) {
    return (
      <div style={BODY_STYLE}>
        <p role="status">Loading changes…</p>
        {openOnMiss}
      </div>
    );
  }
  const patch = findSavedPatch(data, file.path);
  if (patch) return <Preview diff={patch} note={note} />;
  if (fallbackEdits?.length) return <OwnPatches history={fallbackEdits} />;
  return (
    <div style={BODY_STYLE}>
      <p role="status">No saved patch available for this file.</p>
      {openOnMiss}
    </div>
  );
}

const BODY_STYLE: React.CSSProperties = { padding: "4px 8px 8px" };

const PRE_STYLE: React.CSSProperties = {
  overflow: "auto",
  maxHeight: "22rem",
  fontSize: "var(--font-size-code, 12px)",
  lineHeight: 1.55,
  userSelect: "text",
};

function PatchLines({ diff, limited }: { readonly diff: string; readonly limited: boolean }) {
  const lines = diff.split("\n");
  return (
    <pre tabIndex={0} style={PRE_STYLE}>
      {lines.slice(0, limited ? 400 : undefined).map((line, i) => (
        <span
          key={i}
          className={
            line.startsWith("+")
              ? "text-diff-addition"
              : line.startsWith("-")
                ? "text-diff-deletion"
                : "text-muted-foreground"
          }
        >
          {line + "\n"}
        </span>
      ))}
      {limited && lines.length > 400 ? "Preview limited to 400 lines" : null}
    </pre>
  );
}

function RecordedText({
  label,
  text,
  limited,
}: {
  readonly label: string;
  readonly text: string;
  readonly limited: boolean;
}) {
  const lines = text.split("\n");
  const shown = limited ? lines.slice(0, 400) : lines;
  return (
    <div className="mb-2 last:mb-0">
      <p className="mb-1 text-xs text-muted-foreground">{label}</p>
      <pre tabIndex={0} style={PRE_STYLE} className="text-muted-foreground">
        {text === "" ? "Empty content." : shown.join("\n")}
        {limited && lines.length > 400 ? "\nPreview limited to 400 lines" : null}
      </pre>
    </div>
  );
}

function Preview({
  diff,
  content,
  note,
  open,
}: {
  readonly diff?: string;
  readonly content?: ReturnType<typeof toolCallDiff>["content"];
  readonly note?: string | null | undefined;
  readonly open?: React.ReactNode;
}) {
  // The full diff is one click away, so the preview can stop early.
  const limited = Boolean(open);
  return (
    <div style={BODY_STYLE}>
      {note && <p className="mb-1 text-xs text-muted-foreground">{note}</p>}
      {diff ? (
        <PatchLines diff={diff} limited={limited} />
      ) : content?.length ? (
        content.map(({ label, text }) => (
          <RecordedText key={label} label={label} text={text} limited={limited} />
        ))
      ) : open ? (
        <span className="text-muted-foreground">{"Inline patch unavailable. "}</span>
      ) : (
        "Inline patch unavailable. "
      )}
      {open}
    </div>
  );
}

function HoverPatch({
  file,
  anchor,
  close,
}: {
  readonly file: CardFile;
  readonly anchor: React.RefObject<HTMLButtonElement | null>;
  readonly close: (open: false) => void;
}) {
  const panel = React.useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Position the native popover and bind window dismissal events.
  React.useLayoutEffect(() => {
    const pop = panel.current;
    const button = anchor.current;
    const win = button?.ownerDocument.defaultView;
    if (!pop || !button || !win) return;
    const rect = button.getBoundingClientRect();
    const below = win.innerHeight - rect.bottom;
    const above = rect.top > below;
    pop.style.maxHeight = Math.max(0, Math.min(320, (above ? rect.top : below) - 10)) + "px";
    pop.style[above ? "bottom" : "top"] = (above ? win.innerHeight - rect.top : rect.bottom) + "px";
    pop.showPopover();
    pop.style.left = Math.max(8, Math.min(rect.left, win.innerWidth - pop.offsetWidth - 8)) + "px";
    const dismiss = (event: Event) => {
      if (event instanceof win.KeyboardEvent && event.key !== "Escape") return;
      if (event.type === "scroll" && event.target instanceof win.Node && pop.contains(event.target))
        return;
      close(false);
    };
    const controller = new win.AbortController();
    for (const type of ["keydown", "resize", "scroll", "blur"])
      win.addEventListener(type, dismiss, {
        capture: true,
        signal: controller.signal,
      });
    return () => controller.abort();
  }, [anchor, close]);
  return (
    <div
      ref={panel}
      popover="manual"
      role="region"
      aria-label={"Preview " + file.path}
      className="rounded-lg border bg-popover text-popover-foreground shadow-lg"
      style={{
        position: "fixed",
        inset: "auto",
        margin: 0,
        padding: 0,
        width: "min(42rem, calc(100% - 16px))",
        overflow: "auto",
        overscrollBehavior: "contain",
      }}
    >
      <div className="sticky top-0 bg-popover px-2 py-1 text-xs truncate">{file.path}</div>
      {file.turn != null ? (
        <SavedPatch file={{ path: file.path, turn: file.turn }} fallbackEdits={file.history} />
      ) : (
        <OwnPatches history={file.history} />
      )}
    </div>
  );
}

function Row({ file, label }: { readonly file: CardFile; readonly label?: string | undefined }) {
  const [expanded, setExpanded] = React.useState(false);
  const [hover, setHover] = React.useState(false);
  const anchor = React.useRef<HTMLButtonElement>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the pending hover timer when a virtualized row unmounts.
  React.useEffect(() => () => clearTimeout(timer.current), []);
  function dismiss() {
    clearTimeout(timer.current);
    setHover(false);
  }
  const canExpand = file.history.length > 0 || file.turn != null;
  const look = {
    title: file.path,
    className: "flex min-w-0 items-center gap-1 rounded-sm text-left hover:bg-muted",
    style: {
      width: "100%",
      padding: "4px 2px",
      cursor: canExpand ? "pointer" : "default",
    },
  };
  const summary = (
    <>
      {label && "Edited "}
      <span className={label ? "truncate text-primary" : "truncate"}>{label || file.path}</span>
      <Stats file={file} />
    </>
  );
  return (
    <div className="min-w-0" onPointerLeave={dismiss} onPointerCancel={dismiss}>
      {canExpand ? (
        <button
          type="button"
          aria-expanded={expanded}
          ref={anchor}
          onPointerEnter={(event) => {
            if (label || expanded || event.pointerType !== "mouse") return;
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setHover(true), 300);
          }}
          onClick={() => {
            dismiss();
            setExpanded(!expanded);
          }}
          {...look}
        >
          {summary}
          <span aria-hidden className="text-muted-foreground">
            {expanded ? "⌄" : "›"}
          </span>
        </button>
      ) : (
        <div {...look}>{summary}</div>
      )}
      {hover && !expanded && <HoverPatch file={file} anchor={anchor} close={setHover} />}
      {expanded &&
        (!label && file.turn != null ? (
          <SavedPatch file={{ path: file.path, turn: file.turn }} fallbackEdits={file.history} />
        ) : (
          file.history.map((edit) => (
            <Patch key={edit.projected.sourceItemId + ":" + edit.index} edit={edit} />
          ))
        ))}
    </div>
  );
}

export function EditWork(props: WorkEntryRowProps) {
  const ctx = React.use(TimelineRowCtx);
  const projected = props.workEntry.projectedItem;
  if (!projected || !isFileChange(projected)) return null;
  const root = props.workspaceRoot ?? ctx.workspaceRoot ?? ctx.markdownCwd;
  return (
    <div className="min-w-0 text-sm">
      {edits(projected, root).map((edit) => (
        <Row
          key={edit.index}
          file={{ ...edit, history: [edit] }}
          label={edit.path.split(/[\\/]/).pop()}
        />
      ))}
    </div>
  );
}

export function EditSummary({ id }: { readonly id: MessageId }) {
  const gt = useGT();
  const context = React.use(Cards);
  const card = context?.cards.get(id);
  const [open, setOpen] = React.useState(() => context?.opened.has(id) ?? false);
  if (!context || !card) return null;
  const n = card.files.length;
  const long = n > SHOWN_FILES + 1;
  const files = long && !open ? card.files.slice(0, SHOWN_FILES) : card.files;
  return (
    <section aria-label={gt`Changes`} className="my-2 rounded-lg bg-muted px-3 py-2 text-sm">
      <div className="text-muted-foreground">
        {n + (n === 1 ? " file changed" : " files changed")}
        {card.cumulative && " · cumulative edits"}
      </div>
      {files.map((file) => (
        <Row key={file.path} file={file} />
      ))}
      {long && (
        <button
          type="button"
          aria-expanded={open}
          className="w-full cursor-pointer rounded-sm px-0.5 py-1 text-left text-muted-foreground hover:text-foreground"
          onClick={() => {
            if (open) context.opened.delete(id);
            else context.opened.add(id);
            setOpen(!open);
          }}
        >
          {open ? "Show fewer files ⌃" : `Show ${n - SHOWN_FILES} more files ⌄`}
        </button>
      )}
    </section>
  );
}
