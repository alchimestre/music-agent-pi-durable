import { appendFile } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import { createProvider, envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { defineDoc, defineExtension, defineTool, type ToolExecutionApi as ToolApi } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { runMusicAgent } from "./music-agent.ts";

export type Action = "wait" | "give_up";

const PICKS_PATH = process.env.CROSSROADS_PICKS ?? "crossroads-picks.jsonl";
const PICK_KIND = "decision:review";
const CHOICES = ["accept", "skip", "not_found"] as const;

export const MODEL = { provider: "llamacpp", modelId: "qwen4-35b-a3b-custom-qwen4-35b-a3b-compact" } as const;
export const DEFAULT_LLAMA_URL = "https://gpu-server:8080/v1";
// Matches the server's context size; a larger value lets a long transcript overflow it.
const CONTEXT_TOKENS = 131072;
const MAX_OUTPUT_TOKENS = 16384;
export const THINKING = "medium" as const;
export const MAX_TURNS = 30;

export const INSTRUCTIONS = `You run unattended inside a music download loop. Each message reports one acquire + process pass of a
music-agent job whose review queue holds tracks. Work the queue, then stop:
call review without arguments to list it, then settle each listed track with accept (IDX or IDX:N for candidate N),
skip, or not_found. Accept only a candidate whose artist, title, version and duration match the requested track;
prefer lossless. Use not_found when no candidate is that track. Leave a track you are unsure of.
Call status for failure reasons when the listing is not enough.`;

export type DecisionState = { jobId: string | null; accepted: boolean };

export const Decision = defineDoc<DecisionState>({
	kind: "music.decision",
	version: 1,
	scope: "session",
	initial: () => ({ jobId: null, accepted: false }),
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
		if (!flags.length) {
			const listing = await runMusicAgent(["review", "--job", jobId, "--list"], context);
			return { output: text(listing.tail), isError: listing.code !== 0 };
		}
		const before = await runMusicAgent(["review", "--job", jobId, "--list"], context, { whole: true });
		const result = await runMusicAgent(["review", "--job", jobId, ...flags], context);
		if (result.code === 0) await logPicks(args, before.tail, jobId);
		if (args.accept && result.code === 0) {
			await api.commit(async (tx) => {
				(await tx.doc(Decision)).accepted = true;
			}, context);
		}
		return { output: text(result.tail), isError: result.code !== 0 };
	},
});

// One line per settled track, in the shape the crossroads pilot reads: the queue entry the model saw, and its answer.
async function logPicks(args: Partial<Record<(typeof CHOICES)[number], string>>, listing: string, jobId: string): Promise<void> {
	const lines = CHOICES.flatMap((choice) =>
		(args[choice] ?? "").split(",").flatMap((item) => {
			const [idx, candidate] = item.trim().split(":");
			const input = queueEntry(listing, idx);
			if (input === undefined) return [];
			return [JSON.stringify({ kind: PICK_KIND, choice, candidate, jobId, decider: MODEL.modelId, input })];
		}),
	);
	if (lines.length) await appendFile(PICKS_PATH, `${lines.join("\n")}\n`);
}

// An entry is its `  [IDX] …` heading plus the deeper-indented reason and candidate lines under it.
function queueEntry(listing: string, idx: string): string | undefined {
	const lines = listing.split("\n");
	const start = lines.findIndex((line) => line.startsWith(`  [${idx}] `));
	if (start === -1) return undefined;
	const end = lines.findIndex((line, at) => at > start && !line.startsWith("    "));
	return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

const status = defineTool({
	name: "status",
	description: "Show the job's per-track state and failure reasons.",
	parameters: obj({}),
	execute: async (_args, api, context) => {
		const result = await runMusicAgent(["status", "--job", await currentJob(api, context)], context);
		return { output: text(result.tail), isError: result.code !== 0 };
	},
});

export const Triage = defineExtension({ name: "music-triage", tools: [review, status] });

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
