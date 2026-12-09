import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { getRegistry } from "@jackwener/opencli/registry";
import { createReader } from "../lib/reader.mjs";
import { resolveIssue } from "../lib/issue-key.mjs";
import { serve } from "../server.mjs";
import "../issue.js";
import "../images.js";

const issue = "EXAMPLE-123";
const hiddenUrl = "https://tracker.yandex.ru/" + issue;
const imageRefs = Array.from({ length: 10 }, (_, index) => "img-" + index.toString(16).padStart(16, "0"));

test("registers both commands as isolated read-only OpenCLI adapters", () => {
  for (const name of ["issue", "images"]) {
    const command = getRegistry().get("tracker-reader/" + name);
    assert.equal(command.access, "read");
    assert.equal(command.browser, true);
    assert.equal(command.siteSession, "ephemeral");
    assert.equal(command.defaultWindowMode, "background");
  }
  const command = getRegistry().get("tracker-reader/images");
  assert.throws(() => command.validateArgs({ issue, refs: hiddenUrl }), /Pass image references/);
});

test("resolves a branch, masks output, and detects comment and image edits", async () => {
  assert.equal(await resolveIssue({ branch: "feature/" + issue + "-short-title" }), issue);
  await assert.rejects(() => resolveIssue({ branch: "feature/EXAMPLE-1-EXAMPLE-2" }), /Multiple issue keys/);
  const marker = "[Картинка " + imageRefs[0] + "]";
  const snapshot = {
    capturedAt: 1, issue,
    title: "Задача",
    description: { text: "См. " + hiddenUrl, links: [hiddenUrl, "https://example.com/spec"] },
    comments: [{
      id: "first", at: null, author: "Анна Петрова",
      text: "Петрова " + marker, sourceText: "Петрова", imageRefs: [imageRefs[0]],
    }],
    metadata: {
      fields: [{ name: "Наблюдатели", value: ["Анна Петрова", "Пётр Иванов"], people: true }],
      relatedIssues: [],
      statusCategory: "В процессе",
      attachments: [],
      inlineImages: [{ ref: imageRefs[0], commentId: "first", name: "Иванов.png", src: hiddenUrl }],
    },
  };
  let current = snapshot;
  const read = createReader(":memory:", async () => current);
  const initial = await read(issue);
  assert.deepEqual(initial.description, { text: "См. [ссылка на задачу]", links: ["https://example.com/spec"] });
  assert.equal(initial.comments[0].author, "Анна П.");
  assert.equal(initial.comments[0].text, "П. " + marker);
  assert.deepEqual(initial.metadata.fields[0].value, ["Анна П.", "Пётр И."]);
  assert.deepEqual(initial.metadata.inlineImages, [{ ref: imageRefs[0], commentId: "first", name: "И.png",
    width: undefined, height: undefined }]);
  assert.ok(!JSON.stringify(initial).includes(hiddenUrl));
  assert.deepEqual(await read(issue), { issue, newComments: [], editedComments: [] });

  current = {
    ...snapshot,
    capturedAt: 2,
    comments: [{ ...snapshot.comments[0], imageRefs: [imageRefs[1]], text: "Петрова [Картинка " + imageRefs[1] + "]" },
      { id: "second", text: "Новый комментарий" }],
  };
  const delta = await read(issue);
  assert.equal(delta.newComments[0].id, "second");
  assert.equal(delta.editedComments[0].id, "first");
  assert.ok(delta.editedComments[0].text.includes(imageRefs[1]));
  assert.deepEqual(await read(issue), { issue, newComments: [], editedComments: [] });
});

test("keeps link labels in place after masking the surrounding text", async () => {
  const publicUrl = "https://example.com/guide";
  const encodedLink = "https://example.com/redirect?to=" + encodeURIComponent(hiddenUrl);
  const text = "Петрова: руководство и ещё руководство. Внутренний переход.";
  const link = (label, href, start = text.indexOf(label)) => ({ start, end: start + label.length, href });
  const read = createReader(":memory:", async () => ({
    issue, capturedAt: 1, title: "Задача",
    description: {
      text,
      links: [publicUrl, encodedLink],
      inlineLinks: [link("руководство", publicUrl, text.lastIndexOf("руководство")), link("Внутренний переход", encodedLink)],
    },
    comments: [{ id: "first", author: "Анна Петрова", text: "Уточнение" }],
  }));
  const full = await read(issue);
  assert.deepEqual(full.description, {
    text: "П.: руководство и ещё [руководство](https://example.com/guide). Внутренний переход.",
    links: [publicUrl],
  });
});

test("serves ten selected images in one read-only MCP request", async () => {
  const requests = [
    { method: "tools/list" },
    { method: "tools/call", params: { name: "click", arguments: { issue } } },
    { method: "tools/call", params: {
      name: "read_tracker_issue", arguments: { issue, mode: "images", imageRefs: [hiddenUrl] },
    } },
    { method: "tools/call", params: {
      name: "read_tracker_issue", arguments: { issue, mode: "images", imageRefs },
    } },
  ];
  const responses = [];
  const input = Readable.from(requests.map((request, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request }) + "\n"));
  const output = new Writable({
    write(chunk, _encoding, done) {
      responses.push(JSON.parse(chunk.toString()));
      done();
    },
  });
  const imageCalls = [];
  await serve(async () => { throw new Error("Unexpected text read"); }, input, output, async (key, refs) => {
    imageCalls.push({ key, refs });
    return refs.map((ref) => ({
      ref, commentId: "first", context: "Комментарий с изображениями",
      mimeType: "image/png", data: "iVBORw0KGgo=",
    }));
  });
  assert.deepEqual(responses[0].result.tools.map(({ name }) => name), ["read_tracker_issue"]);
  assert.equal(responses[1].error.code, -32602);
  assert.equal(responses[2].error.code, -32602);
  assert.deepEqual(imageCalls, [{ key: issue, refs: imageRefs }]);
  const [context, ...blocks] = responses[3].result.content;
  assert.deepEqual(JSON.parse(context.text), { commentId: "first", text: "Комментарий с изображениями" });
  assert.equal(blocks.filter(({ type }) => type === "image").length, 10);
  assert.deepEqual(blocks.filter(({ type }) => type === "text").map(({ text }) => JSON.parse(text).ref), imageRefs);
});
