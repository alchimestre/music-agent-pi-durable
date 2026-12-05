import { spawn } from "node:child_process";
import type { Context } from "@earendil-works/chord/context";

const command = process.env.MUSIC_AGENT ?? "music-agent";
const configPath = process.env.MUSIC_AGENT_CONFIG;

// SIGINT, not SIGTERM: Python unwinds KeyboardInterrupt through its locks and finally blocks; SIGTERM skips them.
export function runMusicAgent(args: string[], context: Context): Promise<number> {
	const configArgs = configPath ? ["--config", configPath] : [];
	const child = spawn(command, [...args, ...configArgs], {
		stdio: "inherit",
		signal: context.abortSignal,
		killSignal: "SIGINT",
	});
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	child.once("error", reject);
	child.once("close", (code) => {
		if (context.abortSignal?.aborted) reject(context.abortSignal.reason);
		else resolve(code ?? 1);
	});
	return promise;
}
