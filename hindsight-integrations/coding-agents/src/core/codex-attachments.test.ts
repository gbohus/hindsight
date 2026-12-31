import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachmentHeadings, retainCodexAttachments } from "./codex-attachments";
import { readCodexTranscript } from "./transcript-codex";

let root: string;
let pdf: string;
let timestamp: string;
const sessionId = "test-chat";
const retainFile = vi.fn(async (_file: Blob, _name: string) => "accepted");
const mentioned = (paths: string[]) =>
  "\n# Files mentioned by the user:\n\n" +
  paths.map((p) => `## ${basename(p)}: ${p}`).join("\n\n") +
  "\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request:\nRead them.";
const send = (
  text: string,
  currentStart = 0,
  bank = "alpha",
  directories = [root],
  anyDirectory = false
) =>
  retainCodexAttachments({
    files: attachmentHeadings(text, timestamp, anyDirectory),
    currentStart,
    sessionId,
    client: { apiUrl: "https://memory.example", bank, retainFile },
    stamp: { tags: [], metadata: {} },
    directories,
    deadline: Date.now() + 5000,
  });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "hs-files-")));
  vi.stubEnv("HOME", root);
  vi.stubEnv("CODEX_HOME", root);
  vi.stubEnv("HINDSIGHT_DIAG_FILE", join(root, "diag"));
  pdf = join(root, "test file.pdf");
  writeFileSync(pdf, "%PDF-1.7\n%%EOF");
  timestamp = new Date(Date.now() + 1000).toISOString();
  retainFile.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("never follows assistant, tool, legacy, inherited or mismatched references", () => {
  const text = mentioned([pdf]);
  const content = [{ type: "text", text }];
  const onPrompt = vi.fn();
  const path = join(root, "rollout.jsonl");
  for (const meta of [
    { id: sessionId, source: "vscode" },
    { id: "other", source: "vscode" },
    { id: sessionId, source: "exec" },
    { id: sessionId, source: { subagent: {} } },
    { id: sessionId, source: "vscode", forked_from_id: "parent" },
  ]) {
    const payload = { type: "item_completed", item: { type: "UserMessage", content } };
    writeFileSync(
      path,
      [
        { type: "session_meta", payload: meta },
        { type: "response_item", payload: { type: "message", role: "user", content } },
        { type: "response_item", payload: { type: "message", role: "assistant", content } },
        { type: "response_item", payload: { type: "function_call_output", output: text } },
        { type: "event_msg", payload: { ...payload, thread_id: "other" } },
        ...(meta.id === sessionId && meta.source === "vscode" && !meta.forked_from_id
          ? []
          : [{ type: "event_msg", payload }]),
      ]
        .map((record) => JSON.stringify({ timestamp, ...record }))
        .join("\n")
    );
    readCodexTranscript(path, { sessionId, onPrompt, onTaskStart: vi.fn() });
  }
  expect(onPrompt).not.toHaveBeenCalled();
  expect(attachmentHeadings("An example:\n" + text, timestamp)).toEqual([]);
  expect(attachmentHeadings(text.replace("## test file.pdf:", "## other.pdf:"), timestamp)).toEqual(
    []
  );
});

it.each([false, true])(
  "skips unsafe files without losing a valid sibling (any directory: %s)",
  async (anyDirectory) => {
    const create = (name: string, bytes = "%PDF-1.7") => {
      const path = join(root, name);
      writeFileSync(path, bytes);
      return path;
    };
    mkdirSync(join(root, "child"));
    const outside = create(join("child", "outside.pdf"));
    const link = join(root, "link.pdf");
    symlinkSync(outside, link);
    const hard = join(root, "hard.pdf");
    linkSync(outside, hard);
    const large = create("large.pdf");
    truncateSync(large, 26 * 1024 * 1024);
    const changed = create("changed.pdf");
    const future = new Date(Date.now() + 60000);
    utimesSync(changed, future, future);
    await send(
      mentioned([
        ...(anyDirectory ? [] : [outside]),
        link,
        hard,
        large,
        changed,
        join(root, "missing.pdf"),
        create("fake.pdf", "plain text"),
        create("data.csv"),
        join(root, "child") + sep + ".." + sep + basename(pdf),
        pdf,
      ]),
      0,
      "alpha",
      anyDirectory ? [] : [root],
      anyDirectory
    );
    expect(retainFile).toHaveBeenCalledTimes(1);
    expect(retainFile).toHaveBeenCalledWith(
      expect.any(Blob),
      basename(pdf),
      expect.anything(),
      expect.any(Number)
    );
  }
);

it("requires active registration even for an apparently valid pasted file", async () => {
  const dir = join(root, "attachments");
  const folder = join(dir, "c4c611a6-b8de-4614-b693-38aa6a4b7e22");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "pasted-text.txt");
  writeFileSync(path, 'A: "quoted"\nsecond line');
  const prompt = `\n# Files pasted by the user:\n\n## ${JSON.stringify('A: "quoted" second line')}: ${path}\n\n## My request:\nRead.`;
  const registry = join(dir, "pasted-text-attachments.json");
  for (const entry of [
    {},
    { attachmentPaths: [], pendingRemovalPaths: [] },
    { attachmentPaths: [path], pendingRemovalPaths: [path] },
    {
      attachmentPaths: [path],
      pendingRemovalPaths: [],
      textExcerptsByPath: { [path]: "wrong preview" },
    },
  ]) {
    writeFileSync(registry, JSON.stringify(entry));
    await send(prompt);
  }
  expect(retainFile).not.toHaveBeenCalled();
  writeFileSync(
    registry,
    JSON.stringify({
      attachmentPaths: [path],
      pendingRemovalPaths: [],
      textExcerptsByPath: { [path]: 'A: "quoted"\nsecond line' },
    })
  );
  for (const fake of ["", "…", "A", "A…"]) {
    await send(prompt.replace(JSON.stringify('A: "quoted" second line'), JSON.stringify(fake)));
  }
  expect(retainFile).not.toHaveBeenCalled();
  await send(prompt);
  expect(retainFile).toHaveBeenCalledTimes(1);
});

it("never backfills old tasks on opt-in or retries a failed upload into a different bank", async () => {
  const text = mentioned([pdf]);
  await send(text, 0, "alpha", []);
  await send(text, 1);
  expect(retainFile).not.toHaveBeenCalled();
  retainFile.mockRejectedValueOnce(new Error("offline"));
  await send(text);
  await send(text, 1, "beta");
  expect(retainFile).toHaveBeenCalledTimes(1);
  await send(text, 1);
  expect(retainFile).toHaveBeenCalledTimes(2);
});

it("serializes overlapping Stops without double submission", async () => {
  const text = mentioned([pdf]);
  const second = join(root, "second.pdf");
  writeFileSync(second, "%PDF-1.7\n%%EOF");
  await Promise.all([send(text), send(mentioned([pdf, second]))]);
  expect(retainFile).toHaveBeenCalledTimes(2);
  expect(retainFile.mock.calls.map((call) => call[1])).toEqual([basename(pdf), basename(second)]);
});

it("accepts both sections in a paste-only request and ignores headings in the body", () => {
  const lead = mentioned([pdf]).split("## My request:")[0];
  const paste = join(root, "Pasted text.txt");
  const text =
    lead +
    `# Files pasted by the user:\n\n## "Two: lines": ${paste}\n\nPasted text contains the user's request.\n\n## My request:\n\n`;
  expect(attachmentHeadings(text, timestamp).map((file) => file.path)).toEqual([pdf, paste]);
  expect(attachmentHeadings(mentioned([pdf]) + text, timestamp).map((file) => file.path)).toEqual([
    pdf,
  ]);
});
