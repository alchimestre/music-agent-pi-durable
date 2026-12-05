import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { configure, createRegistry, defineDoc, defineExtension, Harness, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { MacResult, PlaylistLoop } from "./playlist-loop.ts";
import { INSTRUCTIONS, MAX_TURNS, MODEL, THINKING, Triage } from "./triage.ts";

const MINUTE_MS = 60_000;
const MAX_BODY_BYTES = 16_384;
const DEFAULT_POLL_MINUTES = 60;
const DEFAULT_RETRY_MINUTES = 15;
const DEFAULT_HTTP_PORT = 8080;

const context = BACKGROUND_CONTEXT;
const token = Buffer.from(required("HARNESS_TOKEN"));
const source = required("PLAYLIST");
const pollMs = Number(process.env.POLL_MINUTES ?? DEFAULT_POLL_MINUTES) * MINUTE_MS;
const retryMs = Number(process.env.RETRY_MINUTES ?? DEFAULT_RETRY_MINUTES) * MINUTE_MS;

const LoopDoc = defineDoc<{ taskId: number | null }>({
	kind: "music.loop",
	version: 1,
	scope: "session",
	initial: () => ({ taskId: null }),
	checkpointWhen: () => true,
});

const registry = createRegistry();
registry.install(defineExtension({ name: "music", tasks: [PlaylistLoop] }));
registry.install(Triage);
const models = createModels();
models.setProvider(anthropicProvider());
const storage = await openNodeSqliteStorage(process.env.STATE_DB ?? "./agent.sqlite");
const harness = await Harness.open(storage, { models, registry }, context);
const root = await harness.root(context);
await root.commit((tx) => configure(tx, root.id, {
	model: MODEL,
	thinkingLevel: THINKING,
	instructions: INSTRUCTIONS,
	maxTurns: MAX_TURNS,
}), context);

// One loop per storage: every start finds it again, unless PLAYLIST or the timings changed since it was created.
const loopInput = { source, pollMs, retryMs };
const storedId = (await harness.snapshot(LoopDoc, context))?.taskId ?? null;
const previous = storedId === null ? undefined : await harness.getTask(storedId as TaskId, context);
const current = previous !== undefined && previous.state.status !== "terminal"
	&& JSON.stringify(previous.input) === JSON.stringify(loopInput);
if (previous !== undefined && !current) await harness.abortTask(previous.id, context);
const loopId = (await root.commit(async (tx) => {
	const loop = await tx.doc(LoopDoc);
	if (!current) loop.taskId = await tx.createTask(PlaylistLoop, loopInput, { ownership: { kind: "conversation" } });
	return loop.taskId;
}, context)) as TaskId<null>;
harness.resume();

const server = createServer((request, response) => {
	handle(request, response).catch((error: unknown) => send(response, 500, { error: String(error) }));
});
server.listen(Number(process.env.HTTP_PORT ?? DEFAULT_HTTP_PORT));
console.log(`loop ${loopId} running for ${source}`);

process.once("SIGTERM", () => {
	server.close();
	void harness.close(context).then(() => process.exit(0));
});

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
	if (!authorized(request)) return send(response, 401, { error: "unauthorized" });
	const task = await harness.getTask(loopId, context);
	if (request.method === "GET" && request.url === "/status") return send(response, 200, task?.state ?? null);
	if (request.method === "GET" && request.url === "/work") {
		const checkpoint = task?.state.status === "sleeping" ? (task.state.checkpoint as { phase: string }) : undefined;
		return checkpoint?.phase === "answered" ? send(response, 200, checkpoint) : send(response, 204);
	}
	if (request.method === "POST" && request.url === "/signal") {
		const { seq, value } = JSON.parse(await body(request)) as { seq: number; value: unknown };
		const result = await harness.signal(loopId, MacResult, `mac-${seq}`, value as never, context);
		return send(response, result === "invalid" || result === "not_found" ? 400 : 200, { result });
	}
	send(response, 404, { error: "not found" });
}

function authorized(request: IncomingMessage): boolean {
	const given = Buffer.from(request.headers.authorization?.replace(/^Bearer /, "") ?? "");
	return given.length === token.length && timingSafeEqual(given, token);
}

async function body(request: IncomingMessage): Promise<string> {
	let text = "";
	for await (const chunk of request) {
		text += chunk;
		if (text.length > MAX_BODY_BYTES) throw new Error("body too large");
	}
	return text;
}

function send(response: ServerResponse, status: number, value?: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(value === undefined ? undefined : JSON.stringify(value));
}

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set`);
	return value;
}
