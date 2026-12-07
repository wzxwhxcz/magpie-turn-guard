// Fork test: deterministic tool-output pruning fast path.
// Run: bun scripts/test-fork-prune.js
import assert from "node:assert/strict";
import { pruneToolOutputs, countStats } from "../turn-guard.shared.js";

const user = (t) => ({ type: "message", role: "user", content: [{ type: "input_text", text: t }] });
const asst = (t) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: t }] });
const toolOut = (id, n) => ({ type: "function_call_output", call_id: id, output: "X".repeat(n) });
const toolCall = (id) => ({ type: "function_call", name: "dump", call_id: id, arguments: "{}" });

// Build a conversation: 3 old turns with huge tool outputs + 1 recent turn.
const items = [];
for (let i = 0; i < 3; i++) {
  items.push(user(`old ${i}`), toolCall(`c${i}`), toolOut(`c${i}`, 6000), asst(`old reply ${i}`));
}
items.push(user("recent"), toolCall("cr"), toolOut("cr", 6000), asst("recent reply"));

// keepRecentUsers=1, keepRecentTurns=1: only the last turn is protected.
const r = pruneToolOutputs(items, 1, 1);
assert.equal(r.changed, true, "should truncate old tool outputs");
assert.equal(r.truncated, 3, "3 old tool outputs truncated, recent one kept");
// Recent tool output must be untouched.
const recentOut = r.items[r.items.length - 2];
assert.equal(recentOut.output.length, 6000, "protected tail tool output must stay intact");
// Old tool outputs truncated to cap + marker, call_id kept.
const oldOut = r.items[2];
assert(oldOut.output.length < 6000, "old tool output must shrink");
assert(oldOut.output.includes("truncated by turn-guard"), "must carry truncation marker");
assert.equal(oldOut.call_id, "c0", "call_id must be preserved");
// Conversation backbone intact.
assert.deepEqual(countStats(r.items), countStats(items), "run/user counts must not change");

// No oversized outputs: no change.
const small = [user("a"), toolCall("s"), toolOut("s", 100), asst("b")];
const r2 = pruneToolOutputs(small, 1, 1);
assert.equal(r2.changed, false, "small outputs must not be touched");

console.log("PASS fork/prune-tool-outputs");
