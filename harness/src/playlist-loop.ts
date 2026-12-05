import type { Context } from "@earendil-works/chord/context";
import { defineSignal, defineTask } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { runMusicAgent } from "./music-agent.ts";

export const MacResult = defineSignal({
	name: "music.mac-result",
	version: 1,
	schema: obj({
		ok: bool(),
		jobId: opt(str()),
		finished: opt(bool()),
		searched: opt(bool()),
		detail: opt(str()),
	}),
});

export type MacRequest = { kind: "snapshot"; source: string } | { kind: "deliver"; jobId: string };

export type LoopInput = { source: string; pollMs: number; retryMs: number };

type Checkpoint =
	| { phase: "ask"; seq: number; request: MacRequest }
	| { phase: "answered"; seq: number; request: MacRequest }
	| { phase: "acquire"; seq: number; jobId: string; searched: boolean };

export const macKey = (seq: number) => MacResult.key(`mac-${seq}`);

export const PlaylistLoop = defineTask<LoopInput, Checkpoint, null>({
	name: "music.playlist-loop",
	version: 1,
	initial: (input) => ({ phase: "ask", seq: 0, request: { kind: "snapshot", source: input.source } }),
	phases: {
		ask: (task, runtime, context) => {
			const { seq, request } = task.state.checkpoint as Extract<Checkpoint, { phase: "ask" }>;
			return runtime.commit(
				() => ({ status: "sleeping", signals: [macKey(seq)], checkpoint: { phase: "answered", seq, request } }),
				context,
			);
		},
		answered: async (task, runtime, context) => {
			const { seq, request } = task.state.checkpoint as Extract<Checkpoint, { phase: "answered" }>;
			const state = await runtime.readSignal(MacResult, `mac-${seq}`, context);
			const answer = state?.kind === "value" ? state.value : { ok: false, detail: "no answer" };
			const next = seq + 1;
			const snapshot = { kind: "snapshot", source: task.input.source } as const;
			if (!answer.ok) {
				console.log(`mac ${request.kind} failed: ${answer.detail ?? "unknown"}; retrying later`);
				return runtime.sleepUntil(runtime.now() + task.input.retryMs, { phase: "ask", seq: next, request }, context);
			}
			if (request.kind === "deliver" || answer.finished || answer.jobId === undefined) {
				return runtime.sleepUntil(runtime.now() + task.input.pollMs, { phase: "ask", seq: next, request: snapshot }, context);
			}
			const acquire = { phase: "acquire", seq: next, jobId: answer.jobId, searched: answer.searched ?? false } as const;
			return runtime.commit(() => ({ status: "running", checkpoint: acquire }), context);
		},
		acquire: async (task, runtime, context) => {
			const checkpoint = task.state.checkpoint as Extract<Checkpoint, { phase: "acquire" }>;
			const ok = await acquireAndProcess(checkpoint.jobId, checkpoint.searched, context);
			if (!ok) return runtime.sleepUntil(runtime.now() + task.input.retryMs, { ...checkpoint, searched: true }, context);
			const deliver = { phase: "ask", seq: checkpoint.seq, request: { kind: "deliver", jobId: checkpoint.jobId } } as const;
			return runtime.commit(() => ({ status: "running", checkpoint: deliver }), context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

// Both stages resume by job id, so a phase rerun after a crash or a pause continues the same run.
async function acquireAndProcess(jobId: string, searched: boolean, context: Context): Promise<boolean> {
	const acquired = await runMusicAgent(["acquire", "--job", jobId, ...(searched ? ["--retry"] : [])], context);
	if (acquired !== 0) return false;
	return (await runMusicAgent(["process", "--job", jobId], context)) === 0;
}
