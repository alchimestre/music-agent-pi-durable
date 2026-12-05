import { defineDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { runMusicAgent } from "./music-agent.ts";

export const ACTIONS = ["retry", "forget_tried", "wait", "give_up"] as const;
export type Action = (typeof ACTIONS)[number];

export const MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
export const THINKING = "medium" as const;
export const MAX_TURNS = 30;

export const INSTRUCTIONS = `You run unattended inside a music download loop. Each message reports one acquire + process pass of a
music-agent job, whose results have already been delivered. Do two things, then stop:
1. Work the job's review queue: call review with only jobId to list it, then settle each listed track with accept (IDX or IDX:N
   for candidate N), skip, or not_found. Accept only a candidate whose artist, title, version and duration match the
   requested track; prefer lossless. Use not_found when no candidate is that track. Leave a track you are unsure of.
2. Call decide once with the next step for the tracks still missing:
   - retry: search again now; new peers may have come online.
   - forget_tried: search again now and ask again peers that failed before; use when earlier failures look transient
     (peer offline, socket closed, timeouts), not when peers refused.
   - wait: search again later; use when the network or the daemon misbehaved.
   - give_up: stop searching this job until the next playlist snapshot; use when the missing tracks have no usable
     offers or another pass would only repeat the last one.
Call status for failure reasons when the pass output is not enough. Keep the reason to one sentence.`;

export type DecisionState = { jobId: string | null; action: Action | null; reason: string };

export const Decision = defineDoc<DecisionState>({
	kind: "music.decision",
	version: 1,
	scope: "session",
	initial: () => ({ jobId: null, action: null, reason: "" }),
	checkpointWhen: () => true,
});

const text = (value: string) => [{ type: "text" as const, text: value || "(no output)" }];

const review = defineTool({
	name: "review",
	description: "With only jobId: list the job's review queue. accept/skip/not_found settle tracks; each takes comma-separated track numbers.",
	parameters: obj({
		jobId: str(),
		accept: opt(str({ description: "IDX or IDX:N, comma separated" })),
		skip: opt(str()),
		not_found: opt(str()),
	}),
	execute: async (args, _api, context) => {
		const flags = [
			...(args.accept ? ["--accept", args.accept] : []),
			...(args.skip ? ["--skip", args.skip] : []),
			...(args.not_found ? ["--not-found", args.not_found] : []),
		];
		const result = await runMusicAgent(["review", "--job", args.jobId, ...(flags.length ? flags : ["--list"])], context);
		return { output: text(result.tail), isError: result.code !== 0 };
	},
});

const status = defineTool({
	name: "status",
	description: "Show a job's per-track state and failure reasons.",
	parameters: obj({ jobId: str() }),
	execute: async (args, _api, context) => {
		const result = await runMusicAgent(["status", "--job", args.jobId], context);
		return { output: text(result.tail), isError: result.code !== 0 };
	},
});

const decide = defineTool({
	name: "decide",
	description: "Choose the loop's next step for this job. Call once, last.",
	parameters: obj({ jobId: str(), action: oneOf(ACTIONS), reason: str() }),
	execute: async (args, api, context) => {
		await api.commit(async (tx) => {
			const decision = await tx.doc(Decision);
			decision.jobId = args.jobId;
			decision.action = args.action;
			decision.reason = args.reason;
		}, context);
		return { output: text(`${args.action}: ${args.reason}`), control: { terminate: true } };
	},
});

export const Triage = defineExtension({ name: "music-triage", tools: [review, status, decide] });
