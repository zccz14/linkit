import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { isImageMediaType } from "../src/lib/api.ts";
import { supportedLocales, translate } from "../src/lib/locale.ts";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

function sliceBetween(source: string, startMarker: string, endMarker: string) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} exists`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `${endMarker} follows ${startMarker}`);
  return source.slice(start, end);
}

const attachmentView = sliceBetween(
  app,
  "function AttachmentView",
  "function ImageAttachmentView",
);
const fileAttachmentView = sliceBetween(
  app,
  "function FileAttachmentView",
  "function Directory",
);

test("isImageMediaType distinguishes image attachments from non-image files", () => {
  assert.equal(isImageMediaType("image/png"), true);
  assert.equal(isImageMediaType("image/webp"), true);
  assert.equal(isImageMediaType("image/gif"), true);
  assert.equal(isImageMediaType("application/pdf"), false);
  assert.equal(isImageMediaType("application/zip"), false);
  assert.equal(isImageMediaType("text/plain"), false);
  assert.equal(isImageMediaType("video/mp4"), false);
  assert.equal(isImageMediaType("audio/webm"), false);
});

test("AttachmentView routes non-image attachments to FileAttachmentView and images to ImageAttachmentView", () => {
  assert.match(attachmentView, /if \(!isImageMediaType\(attachment\.media_type\)\)/);
  assert.match(attachmentView, /<FileAttachmentView /);
  assert.match(attachmentView, /<ImageAttachmentView /);
});

test("FileAttachmentView never fetches attachment content on mount and downloads only on click", () => {
  const effect = sliceBetween(
    fileAttachmentView,
    "useEffect(",
    "const handleDownload",
  );
  assert.doesNotMatch(effect, /attachmentObjectUrl/);
  assert.match(
    fileAttachmentView,
    /const handleDownload = async \(\) => \{[\s\S]*attachmentObjectUrl\(sdk, attachment\.id, actAs\)[\s\S]*triggerBlobDownload\(next, attachment\.file_name\)/,
  );
  assert.match(
    fileAttachmentView,
    /<AttachmentTrigger[\s\S]*onClick=\{\(\) => void handleDownload\(\)\}/,
  );
  assert.doesNotMatch(fileAttachmentView, /render=\{<a href=/);
});

test("attachment download copy exists for every supported locale", () => {
  for (const locale of supportedLocales) {
    assert.ok(translate(locale, "attachment.downloading").length > 0);
    assert.ok(translate(locale, "attachment.downloadFailed").length > 0);
    assert.ok(
      translate(locale, "attachment.downloadAction", {
        name: "report.pdf",
      }).includes("report.pdf"),
    );
  }
});
