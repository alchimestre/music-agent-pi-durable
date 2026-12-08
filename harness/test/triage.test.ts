import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { configure, createRegistry, defineExtension, Harness, MemoryStorage, type TaskId } from "@earendil-works/pi-durable";

const dir = await mkdtemp(join(tmpdir(), "triage-"));
const calls = join(dir, "calls.log");
const fake = join(dir, "music-agent");
const picks = join(dir, "picks.jsonl");
const queueEntry = "  [3] A - B — reference 3:00\n      1. flac   3:00 +0s  peer  A - B.flac";
// J1 leaves one track for review; every other job leaves none.
await writeFile(
	fake,
	`#!/bin/sh
echo "$*" >> ${calls}
case "$1 $2 $3 $4" in
"status --job J1 --json") echo '{"counts":{"review":1}}' ;;
"status --job "*" --json") echo '{"counts":{"review":0}}' ;;
"review --job J1 --list") printf '1 needs a decision:\\n\\n${queueEntry.replaceAll("\n", "\\n")}\\n' ;;
*) echo "ok $1" ;;
esac
`,
);
await chmod(fake, 0o755);
process.env.MUSIC_AGENT = fake;
process.env.CROSSROADS_PICKS = picks;
// Dynamic: the loop reads MUSIC_AGENT when its module loads, so the fake must be set first.
const { MacResult, PlaylistLoop } = await import("../src/playlist-loop.ts");
const { MODEL, Triage } = await import("../src/triage.ts");

test("review accepts are processed and delivered before give_up returns to polling", async () => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("review", { accept: "3" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("settled"),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(defineExtension({ name: "music", tasks: [PlaylistLoop] }));
	registry.install(Triage);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context);
	await root.commit((tx) => configure(tx, root.id, { model: MODEL }), context);
	const input = { source: "P", pollMs: 3_600_000, retryMs: 900_000 };
	const loopId = await root.commit((tx) => tx.createTask(PlaylistLoop, input, { ownership: { kind: "conversation" } }), context);
	harness.resume();

	const answer = async (seq: number, value: { ok: boolean; jobId?: string }) => {
		await waitFor(harness, loopId, (s) => s.checkpoint?.phase === "answered" && s.checkpoint.seq === seq);
		await harness.signal(loopId, MacResult, `mac-${seq}`, value, context);
	};
	await answer(0, { ok: true, jobId: "J1" });
	await answer(1, { ok: true, jobId: "J1" });
	const delivered = await waitFor(harness, loopId, (s) => s.checkpoint?.phase === "answered" && s.checkpoint.request?.after === "give_up");
	await harness.signal(loopId, MacResult, `mac-${delivered.checkpoint?.seq}`, { ok: true, jobId: "J1" }, context);
	const polling = await waitFor(harness, loopId, (s) => s.status === "sleeping" && s.checkpoint?.request?.kind === "snapshot");

	assert.ok((polling.until ?? 0) > Date.now());
	const log = (await readFile(calls, "utf8")).trim().split("\n");
	const accept = log.findIndex((line) => line.startsWith("review --job J1 --accept 3"));
	assert.ok(accept > 0, log.join("\n"));
	assert.ok(log.slice(accept + 1).some((line) => line.startsWith("process --job J1")), log.join("\n"));
	const pick = JSON.parse((await readFile(picks, "utf8")).trim());
	assert.deepEqual([pick.kind, pick.choice, pick.jobId, pick.input], ["decision:review", "accept", "J1", queueEntry]);
	await harness.close(context);
});

test("a job with nothing to review is given up on without the model, and not searched again until the playlist changes", async () => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(defineExtension({ name: "music", tasks: [PlaylistLoop] }));
	registry.install(Triage);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context);
	await root.commit((tx) => configure(tx, root.id, { model: MODEL }), context);
	const input = { source: "P", pollMs: 1, retryMs: 1 };
	const loopId = await root.commit((tx) => tx.createTask(PlaylistLoop, input, { ownership: { kind: "conversation" } }), context);
	harness.resume();

	let last = -1;
	const answerNext = async (value: { ok: boolean; jobId?: string }, kind: string) => {
		const asked = await waitFor(harness, loopId, (s) =>
			s.checkpoint?.phase === "answered" && s.checkpoint.request?.kind === kind && s.checkpoint.seq > last);
		last = asked.checkpoint?.seq ?? last;
		await harness.signal(loopId, MacResult, `mac-${last}`, value, context);
	};
	await answerNext({ ok: true, jobId: "K1" }, "snapshot");
	await answerNext({ ok: true, jobId: "K1" }, "deliver");
	await answerNext({ ok: true, jobId: "K1" }, "snapshot");
	await answerNext({ ok: true, jobId: "K2" }, "snapshot");
	await waitFor(harness, loopId, (s) => s.checkpoint?.phase === "answered" && s.checkpoint.request?.kind === "deliver" && s.checkpoint.seq > last);

	const log = (await readFile(calls, "utf8")).trim().split("\n");
	assert.equal(log.filter((line) => line.startsWith("acquire --job K1")).length, 1, log.join("\n"));
	assert.ok(log.some((line) => line.startsWith("acquire --job K2")), log.join("\n"));
	await harness.close(context);
});

type LoopState = {
	status: string;
	until?: number;
	checkpoint?: { phase: string; seq: number; request?: { kind: string; after?: string } };
};

// Polls the stored task state until the condition holds; the loop exposes no event to await.
async function waitFor(
	harness: Harness,
	id: TaskId,
	holds: (state: LoopState) => boolean,
	timeoutMs = 10_000,
): Promise<LoopState> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		// The task's state is the checkpoint union this file reads only a few fields of.
		const state = (await harness.getTask(id, context))?.state as unknown as LoopState | undefined;
		if (state && holds(state)) return state;
		if (Date.now() > deadline) throw new Error(`timed out; last state ${JSON.stringify(state)}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
