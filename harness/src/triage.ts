import type { Context } from "@earendil-works/chord/context";
import { createProvider, envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { defineDoc, defineExtension, defineTool, type ToolExecutionApi as ToolApi } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { runMusicAgent } from "./music-agent.ts";

export const ACTIONS = ["retry", "forget_tried", "wait", "give_up"] as const;
export type Action = (typeof ACTIONS)[number];

export const MODEL = { provider: "llamacpp", modelId: "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL" } as const;
export const DEFAULT_LLAMA_URL = "https://gpu-server:8080/v1";
// Matches the server's context size; a larger value lets a long transcript overflow it.
const CONTEXT_TOKENS = 131072;
const MAX_OUTPUT_TOKENS = 16384;
export const THINKING = "medium" as const;
export const MAX_TURNS = 30;

export const INSTRUCTIONS = `You run unattended inside a music download loop. Each message reports one acquire + process pass of a
music-agent job, and says whether its results were delivered. Do two things, then stop:
1. Work the job's review queue: call review without arguments to list it, then settle each listed track with accept (IDX or IDX:N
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

export type DecisionState = { jobId: string | null; action: Action | null; reason: string; accepted: boolean };

export const Decision = defineDoc<DecisionState>({
	kind: "music.decision",
	version: 1,
	scope: "session",
	initial: () => ({ jobId: null, action: null, reason: "", accepted: false }),
	checkpointWhen: () => true,
});

const text = (value: string) => [{ type: "text" as const, text: value || "(no output)" }];

// The job comes from the loop, never from the model: a transcript holding older jobs cannot steer a tool at one.
async function currentJob(api: ToolApi, context: Context): Promise<string> {
	const jobId = await api.commit(async (tx) => (await tx.doc(Decision)).jobId, context);
	if (jobId === null) throw new Error("no job is waiting for triage");
	return jobId;
}

const review = defineTool({
	name: "review",
	description: "Without arguments: list the job's review queue. accept/skip/not_found settle tracks; each takes comma-separated track numbers.",
	parameters: obj({
		accept: opt(str({ description: "IDX or IDX:N, comma separated" })),
		skip: opt(str()),
		not_found: opt(str()),
	}),
	execute: async (args, api, context) => {
		const jobId = await currentJob(api, context);
		const flags = [
			...(args.accept ? ["--accept", args.accept] : []),
			...(args.skip ? ["--skip", args.skip] : []),
			...(args.not_found ? ["--not-found", args.not_found] : []),
		];
		const result = await runMusicAgent(["review", "--job", jobId, ...(flags.length ? flags : ["--list"])], context);
		if (args.accept && result.code === 0) {
			await api.commit(async (tx) => {
				(await tx.doc(Decision)).accepted = true;
			}, context);
		}
		return { output: text(result.tail), isError: result.code !== 0 };
	},
});

const status = defineTool({
	name: "status",
	description: "Show the job's per-track state and failure reasons.",
	parameters: obj({}),
	execute: async (_args, api, context) => {
		const result = await runMusicAgent(["status", "--job", await currentJob(api, context)], context);
		return { output: text(result.tail), isError: result.code !== 0 };
	},
});

const decide = defineTool({
	name: "decide",
	description: "Choose the loop's next step for this job. Call once, last.",
	parameters: obj({ action: oneOf(ACTIONS), reason: str() }),
	execute: async (args, api, context) => {
		await api.commit(async (tx) => {
			const decision = await tx.doc(Decision);
			decision.action = args.action;
			decision.reason = args.reason;
		}, context);
		return { output: text(`${args.action}: ${args.reason}`), control: { terminate: true } };
	},
});

export const Triage = defineExtension({ name: "music-triage", tools: [review, status, decide] });

export function llamaProvider(baseUrl: string) {
	const model: Model<"openai-completions"> = {
		id: MODEL.modelId,
		name: "Qwen4 35B A3B",
		api: "openai-completions",
		provider: MODEL.provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: CONTEXT_TOKENS,
		maxTokens: MAX_OUTPUT_TOKENS,
		compat: { supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" },
	};
	return createProvider({
		id: MODEL.provider,
		name: "llama.cpp",
		baseUrl,
		auth: { apiKey: envApiKeyAuth("llama.cpp API key", ["LLAMA_API_KEY"]) },
		models: [model],
		api: openAICompletionsApi(),
	});
}
