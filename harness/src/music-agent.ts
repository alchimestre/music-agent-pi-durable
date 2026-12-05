import { spawn } from "node:child_process";
import type { Context } from "@earendil-works/chord/context";

const command = process.env.MUSIC_AGENT ?? "music-agent";
const configPath = process.env.MUSIC_AGENT_CONFIG;
const TAIL_CHARS = 6000;

export type RunResult = { code: number; tail: string };

// SIGINT, not SIGTERM: Python unwinds KeyboardInterrupt through its locks and finally blocks; SIGTERM skips them.
export function runMusicAgent(args: string[], context: Context): Promise<RunResult> {
	const configArgs = configPath ? ["--config", configPath] : [];
	const child = spawn(command, [...args, ...configArgs], {
		stdio: ["ignore", "pipe", "pipe"],
		signal: context.abortSignal,
		killSignal: "SIGINT",
	});
	let tail = "";
	const keep = (chunk: Buffer, sink: NodeJS.WriteStream) => {
		sink.write(chunk);
		tail = (tail + chunk.toString()).slice(-TAIL_CHARS);
	};
	child.stdout.on("data", (chunk: Buffer) => keep(chunk, process.stdout));
	child.stderr.on("data", (chunk: Buffer) => keep(chunk, process.stderr));
	const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
	child.once("error", reject);
	child.once("close", (code) => {
		if (context.abortSignal?.aborted) reject(context.abortSignal.reason);
		else resolve({ code: code ?? 1, tail });
	});
	return promise;
}
