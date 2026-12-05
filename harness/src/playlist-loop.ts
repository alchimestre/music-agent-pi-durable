import type { Context } from "@earendil-works/chord/context";
import { defineSignal, defineTask, SubmissionSettled, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { runMusicAgent } from "./music-agent.ts";
import { type Action, Decision } from "./triage.ts";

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

// Without this bound a model answering `retry` every time would search the network back to back for ever.
const MAX_PASSES_PER_SNAPSHOT = 6;

type Pass = { jobId: string; passes: number; report: string };

export type MacRequest = { kind: "snapshot"; source: string } | ({ kind: "deliver" } & Pass);

export type LoopInput = { source: string; pollMs: number; retryMs: number };

type Checkpoint =
	| { phase: "ask"; seq: number; request: MacRequest }
	| { phase: "answered"; seq: number; request: MacRequest }
	| { phase: "acquire"; seq: number; jobId: string; searched: boolean; forget?: boolean; passes?: number }
	| ({ phase: "triage"; seq: number } & Pass)
	| { phase: "decided"; seq: number; jobId: string; passes: number };

type Runtime = TaskRuntime<LoopInput, Checkpoint, null, object>;

export const macKey = (seq: number) => MacResult.key(`mac-${seq}`);
const triageKey = (seq: number) => `triage-${seq}`;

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
			if (!answer.ok) {
				console.log(`mac ${request.kind} failed: ${answer.detail ?? "unknown"}; retrying later`);
				return runtime.sleepUntil(runtime.now() + task.input.retryMs, { phase: "ask", seq: next, request }, context);
			}
			if (request.kind === "deliver") {
				return next_(runtime, { phase: "triage", seq: next, ...passOf(request) }, context);
			}
			if (answer.finished || answer.jobId === undefined) return poll(task.input, runtime, next, context);
			return next_(runtime, { phase: "acquire", seq: next, jobId: answer.jobId, searched: answer.searched ?? false }, context);
		},
		acquire: async (task, runtime, context) => {
			const checkpoint = task.state.checkpoint as Extract<Checkpoint, { phase: "acquire" }>;
			const passes = (checkpoint.passes ?? 0) + 1;
			const result = await acquireAndProcess(checkpoint, context);
			const pass = { jobId: checkpoint.jobId, passes, report: result.tail };
			if (result.code !== 0) return next_(runtime, { phase: "triage", seq: checkpoint.seq, ...pass }, context);
			return next_(runtime, { phase: "ask", seq: checkpoint.seq, request: { kind: "deliver", ...pass } }, context);
		},
		triage: async (task, runtime, context) => {
			const { seq, jobId, passes, report } = task.state.checkpoint as Extract<Checkpoint, { phase: "triage" }>;
			const conversation = await runtime.conversation(runtime.conversationId, context);
			if (conversation === undefined) throw new Error("the loop's conversation is gone");
			const content = `Job ${jobId}, pass ${passes} of at most ${MAX_PASSES_PER_SNAPSHOT}. Its output ended with:\n\n${report}`;
			return runtime.commit(async (tx) => {
				await conversation.admit(tx, {
					type: "input",
					content,
					requestId: triageKey(seq),
					notify: { taskId: task.id, key: triageKey(seq) },
				});
				return {
					status: "sleeping",
					signals: [SubmissionSettled.key(triageKey(seq))],
					checkpoint: { phase: "decided", seq, jobId, passes },
				};
			}, context);
		},
		decided: (task, runtime, context) => {
			const { seq, jobId, passes } = task.state.checkpoint as Extract<Checkpoint, { phase: "decided" }>;
			return runtime.commit(async (tx) => {
				const action = clampToBudget(await takeDecision(tx, jobId), passes);
				const again = { phase: "acquire", seq: seq + 1, jobId, searched: true, passes } as const;
				if (action === "retry") return { status: "running", checkpoint: again };
				if (action === "forget_tried") return { status: "running", checkpoint: { ...again, forget: true } };
				if (action === "wait") return { status: "sleeping", until: runtime.now() + task.input.retryMs, checkpoint: again };
				const snapshot = { phase: "ask", seq: seq + 1, request: { kind: "snapshot", source: task.input.source } } as const;
				return { status: "sleeping", until: runtime.now() + task.input.pollMs, checkpoint: snapshot };
			}, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

function next_(runtime: Runtime, checkpoint: Checkpoint, context: Context) {
	return runtime.commit(() => ({ status: "running", checkpoint }), context);
}

function poll(input: LoopInput, runtime: Runtime, seq: number, context: Context) {
	const snapshot = { phase: "ask", seq, request: { kind: "snapshot", source: input.source } } as const;
	return runtime.sleepUntil(runtime.now() + input.pollMs, snapshot, context);
}

// A deliver request stored before triage existed carries only the job id.
function passOf(request: { jobId: string } & Partial<Pass>): Pass {
	return { jobId: request.jobId, passes: request.passes ?? 1, report: request.report ?? "(no pass output kept)" };
}

// No decision, or one for another job, means the model never called `decide`: wait, the cautious choice.
async function takeDecision(tx: Tx, jobId: string): Promise<Action> {
	const decision = await tx.doc(Decision);
	const chosen = decision.jobId === jobId && decision.action !== null ? decision.action : "wait";
	console.log(`triage of ${jobId}: ${chosen}${decision.reason ? ` (${decision.reason})` : ""}`);
	decision.jobId = null;
	decision.action = null;
	decision.reason = "";
	return chosen;
}

function clampToBudget(action: Action, passes: number): Action {
	return passes >= MAX_PASSES_PER_SNAPSHOT && action !== "give_up" ? "give_up" : action;
}

// Both stages resume by job id, so a phase rerun after a crash or a pause continues the same run.
async function acquireAndProcess(checkpoint: Extract<Checkpoint, { phase: "acquire" }>, context: Context) {
	const flags = [...(checkpoint.searched ? ["--retry"] : []), ...(checkpoint.forget ? ["--forget-tried"] : [])];
	const acquired = await runMusicAgent(["acquire", "--job", checkpoint.jobId, ...flags], context);
	if (acquired.code !== 0) return acquired;
	return runMusicAgent(["process", "--job", checkpoint.jobId], context);
}
