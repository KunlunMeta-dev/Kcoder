import assert from "node:assert/strict";
import test from "node:test";
import { runAssertions } from "../lib/assertions.mjs";
import { defaultCommandParts } from "../lib/runner-options.mjs";
import { runSlashAfterHistoryAssertions } from "../lib/scenario-assertions.mjs";
import { workProcess } from "../lib/work-observation-scenario.mjs";
import { copiedResponseFrames } from "../lib/scenarios/clipboard.mjs";

test("inline launches the inline surface for both compiled and cargo runners", () => {
  for (const nativeExecutable of [undefined, { path: "/owned/kcoder" }]) {
    const options = { scenario: "full-turn", workspaceDir: "/owned", nativeExecutable };
    assert.ok(!defaultCommandParts(options).args.includes("--no-alt-screen"));
    assert.ok(defaultCommandParts({ ...options, tuiLabMode: "inline" }).args.includes("--no-alt-screen"));
  }
});

test("inline checks the original welcome rows and the submitted text in actual host history", () => {
  const banner = "╭─────╮\n│Hello│\n│Model│\n╰─────╯";
  const notice = "TUI dev mode is running mock scenario full-turn";
  const welcomeText = banner + "\n\n" + notice + "\n› input";
  const message = "Run the complete scenario";
  const original = banner + "\n\n" + notice + "\n\n› " + message;
  const check = (scrollTopText, name) => runAssertions({
    mode: "inline", scenario: "full-turn", message, welcomeText, scrollTopText,
    trace: [], text: "", ptyLog: "", requestEvidence: { hasAllRequired: true }, historyEvidence: { hasAllRequired: true },
  }).checks.find(row => row.name === name)?.ok;
  assert.equal(check(original, "inline-welcome-history-intact"), true);
  assert.equal(check(original.replace("│Model│\n", ""), "inline-welcome-history-intact"), false);
  assert.equal(check(original, "first-user-message-present"), true);
  assert.equal(check(original.replace(message, ""), "first-user-message-present"), false);
});

test("work observation reuses the identity verified by the runner for both processes", async () => {
  const binary = { path: process.execPath, sha256: "test-digest" };
  const result = await workProcess({ nativeExecutable: binary });
  assert.equal(result.binary, process.execPath);
  assert.deepEqual(result.prefix, []);
});

test("check every displayed slash row including newer commands and reject leftover text", () => {
  const rows = ["/help", "/quit", "/outline", "/jump", "/agent", "/new", "/luna", "/init"];
  const evaluate = commands => {
    const dimensions = { scrollHeight: 300, clientHeight: 300, scrollTop: 0 };
    const text = ["tui-lab-final-sentinel", ...commands.map(row => "  " + row.padEnd(16) + "Description."), "› /"].join("\n");
    return runSlashAfterHistoryAssertions({ text, beforeDimensions: dimensions, dimensions });
  };
  assert.equal(evaluate(rows).ok, true);
  assert.ok(evaluate(rows.slice(0, 7)).failed.includes("slash-menu-rows-have-no-transcript-residue"));
  assert.ok(evaluate(rows.map(row => row === "/jump" ? "/jump   │" : row)).failed.includes("slash-menu-rows-have-no-transcript-residue"));
});

test("terminal-only copy proves two complete OSC 52 payloads without reading the system clipboard", () => {
  const data = Buffer.from("body tui-lab-final-sentinel").toString("base64");
  assert.equal(copiedResponseFrames("Sent an OSC 52 copy request"), 0);
  assert.equal(copiedResponseFrames("\x1b]52;c;YQ==\x07"), 0);
  assert.equal(copiedResponseFrames("\x1b]52;c;" + data + "\x07\x1b]52;c;" + data + "\x1b\\"), 2);
});
