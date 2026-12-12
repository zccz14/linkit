import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { translate } from "../src/lib/locale.ts";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const api = readFileSync(new URL("../src/lib/api.ts", import.meta.url), "utf8");

const page = (() => {
  const start = app.indexOf("function CybionThreadTokens");
  assert.ok(start >= 0, "CybionThreadTokens exists");
  return app.slice(start, start + 6_500);
})();

test("the Cybion Thread Token page manages scopes through the settings route", () => {
  assert.match(api, /export type CybionThreadTokenSettings = \{/);
  assert.match(
    page,
    /api<CybionThreadTokenSettings>\(sdk, "\/api\/settings\/cybion-thread-token"\)/,
  );
  assert.match(page, /method: "PUT"/);
  assert.match(page, /<Switch/);
  assert.match(page, /agent_guide_url/);
});

test("the Cybion Thread Token route and navigation entry are wired", () => {
  assert.match(app, /path="\/settings\/cybion"/);
  assert.match(app, /to: "\/settings\/cybion"/);
});

test("both locales describe Cybion Thread Token scopes and agent guide", () => {
  for (const key of [
    "navigation.cybion",
    "cybionSettings.title",
    "cybionSettings.description",
    "cybionSettings.scopesTitle",
    "cybionSettings.scope.messagesRead.label",
    "cybionSettings.scope.messagesWrite.label",
    "cybionSettings.scope.directoryRead.label",
    "cybionSettings.scope.conversationsManage.label",
    "cybionSettings.scope.profileWrite.label",
    "cybionSettings.guideTitle",
  ] as const) {
    assert.ok(translate("en", key).length > 0);
    assert.ok(translate("zh-CN", key).length > 0);
  }
});
