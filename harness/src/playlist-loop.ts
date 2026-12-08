import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineSignal, defineTask, SubmissionSettled, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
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

// Without this bound a pass failing every time would be retried for ever.
const MAX_PASSES_PER_SNAPSHOT = 6;
const HOUR_MS = 3_600_000;
// Peers that were offline come back, so a job given up on is searched again after this long even unchanged.
const GIVE_UP_COOLDOWN_MS = 24 * HOUR_MS;

// Job id → when triage gave up on it. A job is one exact tracklist, so seeing its id again means nothing changed.
const GivenUp = defineDoc<{ jobs: Record<string, number> }>({
	kind: "music.given-up",
	version: 1,
	scope: "session",
	initial: () => ({ jobs: {} }),
	checkpointWhen: () => true,
});

type Pass = { jobId: string; passes: number; report: string; failed?: boolean };

export type MacRequest = { kind: "snapshot"; source: string } | ({ kind: "deliver"; after?: Action } & Pass);

export type LoopInput = { source: string; pollMs: number; retryMs: number };

type Checkpoint =
	| { phase: "ask"; seq: number; request: MacRequest }
	| { phase: "answered"; seq: number; request: MacRequest }
	| { phase: "acquire"; seq: number; jobId: string; searched: boolean; passes?: number }
	| ({ phase: "triage"; seq: number } & Pass)
	| { phase: "decided"; seq: number; jobId: string; passes: number }
	| { phase: "settle"; seq: number; jobId: string; passes: number; after: Action };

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
			if (request.kind === "deliver" && request.after !== undefined) {
				return runtime.commit((tx) => afterTriage(tx, task.input, runtime, request, request.after!, next), context);
			}
			if (request.kind === "deliver") {
				return next_(runtime, { phase: "triage", seq: next, ...passOf(request) }, context);
			}
			if (answer.finished || answer.jobId === undefined) return poll(task.input, runtime, next, context);
			const jobId = answer.jobId;
			return runtime.commit(async (tx) => {
				if (await resting(tx, jobId, runtime.now())) {
					console.log(`${jobId} was given up on less than a day ago and is unchanged; not searching`);
					return { status: "sleeping", until: runtime.now() + task.input.pollMs, checkpoint: snapshotAsk(task.input, next) } as const;
				}
				return { status: "running", checkpoint: { phase: "acquire", seq: next, jobId, searched: answer.searched ?? false } } as const;
			}, context);
		},
		acquire: async (task, runtime, context) => {
			const checkpoint = task.state.checkpoint as Extract<Checkpoint, { phase: "acquire" }>;
			const passes = (checkpoint.passes ?? 0) + 1;
			const result = await acquireAndProcess(checkpoint, context);
			const pass = { jobId: checkpoint.jobId, passes, report: result.tail };
			if (result.code !== 0) return next_(runtime, { phase: "triage", seq: checkpoint.seq, ...pass, failed: true }, context);
			return next_(runtime, { phase: "ask", seq: checkpoint.seq, request: { kind: "deliver", ...pass } }, context);
		},
		triage: async (task, runtime, context) => {
			const { seq, jobId, passes, report, failed } = task.state.checkpoint as Extract<Checkpoint, { phase: "triage" }>;
			if (failed || (await reviewCount(jobId, context)) === 0) {
				const action = nextStep(passes, failed ?? false);
				console.log(`triage of ${jobId}: ${action} (${failed ? "the pass failed" : "nothing waits for review"})`);
				return runtime.commit((tx) => afterTriage(tx, task.input, runtime, { jobId, passes }, action, seq + 1), context);
			}
			const conversation = await runtime.conversation(runtime.conversationId, context);
			if (conversation === undefined) throw new Error("the loop's conversation is gone");
			const content = `Job ${jobId}, pass ${passes}. It finished and left tracks for review. Its output ended with:\n\n${report}`;
			return runtime.commit(async (tx) => {
				await conversation.admit(tx, {
					type: "input",
					content,
					requestId: triageKey(seq),
					notify: { taskId: task.id, key: triageKey(seq) },
				});
				Object.assign(await tx.doc(Decision), { jobId, accepted: false });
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
				const accepted = await takeAccepted(tx, jobId);
				const pass = { jobId, passes, after: nextStep(passes, false) };
				if (accepted) return { status: "running", checkpoint: { phase: "settle", seq: seq + 1, ...pass } };
				return afterTriage(tx, task.input, runtime, pass, pass.after, seq + 1);
			}, context);
		},
		// Tracks accepted in review sit in staging until processed and imported; give_up alone would strand them.
		settle: async (task, runtime, context) => {
			const { seq, jobId, passes, after } = task.state.checkpoint as Extract<Checkpoint, { phase: "settle" }>;
			const result = await runMusicAgent(["process", "--job", jobId], context);
			const request = { kind: "deliver", jobId, passes, report: result.tail, after } as const;
			return next_(runtime, { phase: "ask", seq, request }, context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

function next_(runtime: Runtime, checkpoint: Checkpoint, context: Context) {
	return runtime.commit(() => ({ status: "running", checkpoint }), context);
}

function poll(input: LoopInput, runtime: Runtime, seq: number, context: Context) {
	return runtime.sleepUntil(runtime.now() + input.pollMs, snapshotAsk(input, seq), context);
}

function snapshotAsk(input: LoopInput, seq: number) {
	return { phase: "ask", seq, request: { kind: "snapshot", source: input.source } } as const;
}

async function afterTriage(tx: Tx, input: LoopInput, runtime: Runtime, pass: { jobId: string; passes?: number }, action: Action, seq: number) {
	if (action === "wait") {
		const again = { phase: "acquire", seq, jobId: pass.jobId, searched: true, passes: pass.passes ?? 1 } as const;
		return { status: "sleeping", until: runtime.now() + input.retryMs, checkpoint: again } as const;
	}
	await rememberGiveUp(tx, pass.jobId, runtime.now());
	return { status: "sleeping", until: runtime.now() + input.pollMs, checkpoint: snapshotAsk(input, seq) } as const;
}

async function resting(tx: Tx, jobId: string, now: number): Promise<boolean> {
	const givenUpAt = (await tx.doc(GivenUp)).jobs[jobId];
	return givenUpAt !== undefined && now - givenUpAt < GIVE_UP_COOLDOWN_MS;
}

async function rememberGiveUp(tx: Tx, jobId: string, now: number): Promise<void> {
	const doc = await tx.doc(GivenUp);
	const current = Object.entries(doc.jobs).filter(([, at]) => now - at < GIVE_UP_COOLDOWN_MS);
	doc.jobs = Object.fromEntries([...current, [jobId, now]]);
}

// A failed pass is retried later, up to the budget; a finished one has been searched as far as it goes.
function nextStep(passes: number, failed: boolean): Action {
	return failed && passes < MAX_PASSES_PER_SNAPSHOT ? "wait" : "give_up";
}

async function reviewCount(jobId: string, context: Context): Promise<number | undefined> {
	const result = await runMusicAgent(["status", "--job", jobId, "--json"], context, { whole: true });
	return result.code === 0 ? parseReviewCount(result.tail) : undefined;
}

function parseReviewCount(statusJson: string): number | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(statusJson);
	} catch {
		return undefined;
	}
	const counts = parsed && typeof parsed === "object" && "counts" in parsed ? parsed.counts : undefined;
	const review = counts && typeof counts === "object" && "review" in counts ? counts.review : undefined;
	return typeof review === "number" ? review : undefined;
}

// A deliver request stored before triage existed carries only the job id.
function passOf(request: { jobId: string } & Partial<Pass>): Pass {
	return { jobId: request.jobId, passes: request.passes ?? 1, report: request.report ?? "(no pass output kept)" };
}

async function takeAccepted(tx: Tx, jobId: string): Promise<boolean> {
	const decision = await tx.doc(Decision);
	const accepted = decision.jobId === jobId && decision.accepted;
	console.log(`triage of ${jobId}: give_up${accepted ? " after review accepts" : " after review"}`);
	Object.assign(decision, { jobId: null, accepted: false });
	return accepted;
}

// Both stages resume by job id, so a phase rerun after a crash or a pause continues the same run.
async function acquireAndProcess(checkpoint: Extract<Checkpoint, { phase: "acquire" }>, context: Context) {
	const flags = checkpoint.searched ? ["--retry"] : [];
	const acquired = await runMusicAgent(["acquire", "--job", checkpoint.jobId, ...flags], context);
	if (acquired.code !== 0) return acquired;
	return runMusicAgent(["process", "--job", checkpoint.jobId], context);
}
