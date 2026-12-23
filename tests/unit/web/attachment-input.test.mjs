import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  extractClipboardFiles,
  screenAttachmentBatch,
  uniqueAttachmentName,
} = await jiti.import(resolve("web/lib/attachment-input.ts"));

function file({ name = "", type = "", size = 4, data = new Uint8Array([1, 2, 3, 4]) } = {}) {
  return {
    name,
    type,
    size,
    async arrayBuffer() {
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    },
  };
}

test("extractClipboardFiles returns no files for missing clipboard data", () => {
  assert.deepEqual(extractClipboardFiles(null), []);
  assert.deepEqual(extractClipboardFiles(undefined), []);
  assert.deepEqual(extractClipboardFiles({}), []);
  assert.deepEqual(extractClipboardFiles({ files: [], items: [] }), []);
});

test("extractClipboardFiles uses files only when present and preserves order", () => {
  const first = file({ name: "first.png", type: "image/png" });
  const second = file({ name: "second.txt", type: "text/plain", size: 0 });
  const itemFile = file({ name: "item.png", type: "image/png" });
  const result = extractClipboardFiles({
    files: [first, second],
    items: [{ kind: "file", getAsFile: () => itemFile }],
  });
  assert.deepEqual(result, [first, second]);
  assert.equal(result[1].size, 0, "zero-byte files are preserved");
});

test("extractClipboardFiles falls back to file items without mixing sources", () => {
  const first = file({ name: "first.png", type: "image/png" });
  const second = file({ name: "second.png", type: "image/png", size: 0 });
  const result = extractClipboardFiles({
    files: [],
    items: [
      { kind: "string", getAsFile: () => first },
      { kind: "file", getAsFile: () => null },
      { kind: "file", getAsFile: () => first },
      { kind: "file", getAsFile: () => second },
    ],
  });
  assert.deepEqual(result, [first, second]);
});

test("uniqueAttachmentName generates deterministic pasted names and extensions", () => {
  assert.equal(uniqueAttachmentName([], "", "image/png"), "pasted-image-1.png");
  assert.equal(uniqueAttachmentName(new Set(["pasted-image-1.png"]), "  ", "image/png"), "pasted-image-2.png");
  assert.equal(uniqueAttachmentName(["pasted-image-1.png", "pasted-image-2.png"], "", "image/png"), "pasted-image-3.png");
  assert.equal(uniqueAttachmentName([], "", "image/jpeg"), "pasted-image-1.jpg");
  assert.equal(uniqueAttachmentName([], "", "image/webp; charset=binary"), "pasted-image-1.webp");
  assert.equal(uniqueAttachmentName([], "", "image/gif"), "pasted-image-1.gif");
  assert.equal(uniqueAttachmentName([], "", "image/bmp"), "pasted-image-1.bin");
  assert.equal(uniqueAttachmentName([], "", "text/plain"), "pasted-file-1.bin");
  assert.equal(uniqueAttachmentName([], "", ""), "pasted-file-1.bin");
});

test("uniqueAttachmentName trims, adds missing MIME extensions, and suffixes collisions", () => {
  assert.equal(uniqueAttachmentName([], "  photo  ", "image/png"), "photo.png");
  assert.equal(uniqueAttachmentName([], "notes", "text/plain"), "notes.bin");
  assert.equal(uniqueAttachmentName([], "notes.txt", "text/plain"), "notes.txt");
  assert.equal(uniqueAttachmentName([], "archive.tar.gz", "application/gzip"), "archive.tar.gz");
  assert.equal(uniqueAttachmentName(["photo.png"], "photo.png", "image/png"), "photo-2.png");
  assert.equal(uniqueAttachmentName(["photo.png", "photo-2.png"], "photo.png", "image/png"), "photo-3.png");
  assert.equal(
    uniqueAttachmentName(["photo.png", "photo-2.png", "photo-3.png"], "photo.png", "image/png"),
    "photo-4.png",
  );
});

test("screenAttachmentBatch accepts valid files in order with unique names and reserved bytes", () => {
  const first = file({ name: "same.png", type: "image/png", size: 3 });
  const second = file({ name: "same.png", type: "image/png", size: 5 });
  const result = screenAttachmentBatch([], [first, second]);
  assert.deepEqual(result.accepted, [
    { file: first, name: "same.png" },
    { file: second, name: "same-2.png" },
  ]);
  assert.deepEqual(result.issues, []);
  assert.equal(result.reservedBytes, 8);
});

test("screenAttachmentBatch names against existing and reserved names", () => {
  const existing = [{ name: "pasted-image-1.png", size: 4 }];
  const incoming = [file({ name: "", type: "image/png", size: 6 })];
  const result = screenAttachmentBatch(existing, incoming);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0].name, "pasted-image-2.png");
  assert.equal(result.reservedBytes, 6);
});

test("screenAttachmentBatch reports empty and oversized files and keeps valid ones", () => {
  const empty = file({ name: "empty.txt", type: "text/plain", size: 0 });
  const big = file({ name: "big.bin", type: "application/octet-stream", size: 11 });
  const good = file({ name: "good.txt", type: "text/plain", size: 4 });
  const result = screenAttachmentBatch([], [empty, big, good], {
    maxAttachments: 10,
    maxAttachmentBytes: 10,
    maxTotalBytes: 100,
  });
  assert.deepEqual(result.accepted.map((entry) => entry.name), ["good.txt"]);
  assert.deepEqual(result.issues, [
    { key: "chat.attachment_empty", name: "empty.txt" },
    { key: "chat.attachment_size", name: "big.bin" },
  ]);
  assert.equal(result.reservedBytes, 4);
});

test("screenAttachmentBatch enforces attachment count limit and stops accepting", () => {
  const incoming = Array.from({ length: 5 }, (_, index) => file({
    name: `f${index}.txt`,
    type: "text/plain",
    size: 1,
  }));
  const result = screenAttachmentBatch([{ name: "existing.txt", size: 2 }], incoming, {
    maxAttachments: 3,
    maxAttachmentBytes: 10,
    maxTotalBytes: 100,
  });
  assert.deepEqual(result.accepted.map((entry) => entry.name), ["f0.txt", "f1.txt"]);
  assert.deepEqual(result.issues, [{ key: "chat.attachment_count", count: 3 }]);
  assert.equal(result.reservedBytes, 2);
});

test("screenAttachmentBatch enforces total bytes limit and stops accepting", () => {
  const incoming = [
    file({ name: "a.txt", type: "text/plain", size: 6 }),
    file({ name: "b.txt", type: "text/plain", size: 6 }),
    file({ name: "c.txt", type: "text/plain", size: 1 }),
  ];
  const result = screenAttachmentBatch([{ name: "existing.txt", size: 5 }], incoming, {
    maxAttachments: 10,
    maxAttachmentBytes: 10,
    maxTotalBytes: 15,
  });
  assert.deepEqual(result.accepted.map((entry) => entry.name), ["a.txt"]);
  assert.deepEqual(result.issues, [{ key: "chat.attachment_total" }]);
  assert.equal(result.reservedBytes, 6);
});

test("screenAttachmentBatch defaults to the shared attachment domain limits", () => {
  const incoming = Array.from({ length: 11 }, (_, index) => file({
    name: `f${index}.txt`,
    type: "text/plain",
    size: 1,
  }));
  const result = screenAttachmentBatch([], incoming);
  assert.equal(result.accepted.length, 10);
  assert.deepEqual(result.issues, [{ key: "chat.attachment_count", count: 10 }]);
  assert.equal(result.reservedBytes, 10);
});
