import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, type Provider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { configure, createRegistry, defineExtension, Harness, MemoryStorage, type TaskId } from "@earendil-works/pi-durable";

const dir = await mkdtemp(join(tmpdir(), "triage-"));
const calls = join(dir, "calls.log");
const fake = join(dir, "music-agent");
const picks = join(dir, "picks.jsonl");
// One job id per line, admitted in turn; the last one repeats.
const admits = join(dir, "admits");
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
"spotify admit "*)
	id=$(head -n 1 ${admits})
	if [ "$(wc -l < ${admits})" -gt 1 ]; then sed -i.bak 1d ${admits}; fi
	echo "{\\"job_id\\":\\"$id\\",\\"finished\\":false,\\"searched\\":false}" ;;
*) echo "ok $1" ;;
esac
`,
);
await chmod(fake, 0o755);
process.env.MUSIC_AGENT = fake;
process.env.CROSSROADS_PICKS = picks;
// Dynamic: the loop reads MUSIC_AGENT when its module loads, so the fake must be set first.
const { PlaylistLoop } = await import("../src/playlist-loop.ts");
const { MODEL, Triage } = await import("../src/triage.ts");

test("review accepts are processed and removed from the playlist before give_up returns to polling", async () => {
	await writeFile(admits, "J1\n");
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("review", { accept: "3" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("settled"),
	]);
	const { harness, loopId } = await start(faux.provider, { source: "P", pollMs: 3_600_000, retryMs: 900_000 });

	const polling = await waitFor(harness, loopId, (s) => s.status === "sleeping" && s.checkpoint?.phase === "snapshot");

	assert.ok((polling.until ?? 0) > Date.now());
	const log = (await readFile(calls, "utf8")).trim().split("\n");
	const accept = log.findIndex((line) => line.startsWith("review --job J1 --accept 3"));
	assert.ok(accept > 0, log.join("\n"));
	const settled = log.findIndex((line, index) => index > accept && line.startsWith("process --job J1"));
	assert.ok(settled > 0, log.join("\n"));
	assert.ok(log.slice(settled + 1).some((line) => line.startsWith("spotify reconcile --job J1 --apply")), log.join("\n"));
	const pick = JSON.parse((await readFile(picks, "utf8")).trim());
	assert.deepEqual([pick.kind, pick.choice, pick.jobId, pick.input], ["decision:review", "accept", "J1", queueEntry]);
	await harness.close(context);
});

test("a job with nothing to review is given up on without the model, and not searched again until the playlist changes", async () => {
	await writeFile(admits, "K1\nK1\nK2\n");
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] });
	const { harness, loopId } = await start(faux.provider, { source: "P", pollMs: 1, retryMs: 1 });

	await waitFor(harness, loopId, () => readFileSync(calls, "utf8").includes("acquire --job K2"));

	const log = (await readFile(calls, "utf8")).trim().split("\n");
	assert.equal(log.filter((line) => line.startsWith("acquire --job K1")).length, 1, log.join("\n"));
	assert.ok(log.some((line) => line.startsWith("acquire --job K2")), log.join("\n"));
	await harness.close(context);
});

async function start(provider: Provider, input: { source: string; pollMs: number; retryMs: number }) {
	const models = createModels();
	models.setProvider(provider);
	const registry = createRegistry();
	registry.install(defineExtension({ name: "music", tasks: [PlaylistLoop] }));
	registry.install(Triage);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context);
	await root.commit((tx) => configure(tx, root.id, { model: MODEL }), context);
	const loopId = await root.commit((tx) => tx.createTask(PlaylistLoop, input, { ownership: { kind: "conversation" } }), context);
	harness.resume();
	return { harness, loopId };
}

type LoopState = {
	status: string;
	until?: number;
	checkpoint?: { phase: string; seq: number; jobId?: string };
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
