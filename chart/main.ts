import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { App, Chart, Duration, Size } from "cdk8s";
import * as kplus from "cdk8s-plus-36";
import { parse, stringify } from "smol-toml";

const HARNESS_PORT = 8080;
const HARNESS_NODE_PORT = 30080;
// Soulseek advertises its listen port, so the router must forward this same port to the Mac.
const SLSK_PORT = 30020;
const STOP_GRACE_SECONDS = 60;
const DATA_SIZE_GIB = 1;
const DATA_DIR = "/data";
// music-agent's default resolves inside the venv once installed non-editable; this is the Dockerfile's checkout.
const NORMALIZER = "/opt/music-agent/vendor/loudness_normalizer/loudness_normalizer.py";
const LLAMA_CA_DIR = "/etc/llama";
const LLAMA_CA_FILE = "tls.crt";

const sourceConfigPath = required("MUSIC_AGENT_CONFIG", "point it at music-agent's config.toml");
const llamaCert = readFileSync(required("LLAMA_TLS_CERT", "point it at the llama.cpp server's certificate"), "utf8");
const sourceConfig = parse(readFileSync(sourceConfigPath, "utf8")) as Record<string, Record<string, unknown>>;
const configDir = dirname(sourceConfigPath);
const hostPath = (value: string) => resolve(configDir, value.replace(/^~(?=\/|$)/, homedir()));

const paths = sourceConfig.paths as Record<string, string>;
const lanes = {
	staging: hostPath(paths.staging),
	lossless: hostPath(paths.lossless),
	lossy: hostPath(paths.lossy),
	state: hostPath(paths.state),
	peers: hostPath(paths.peers),
};
const taxonomy = hostPath((sourceConfig.genres as Record<string, string>).taxonomy);

// The pod only acquires and processes: import needs rekordbox's process check and key, which exist only on the Mac.
const podConfig = stringify({
	...sourceConfig,
	paths: lanes,
	soulseek: { ...sourceConfig.soulseek, command: ["soulseek-rs", "daemon"], state_dir: `${DATA_DIR}/slsk` },
	genres: { ...sourceConfig.genres, taxonomy },
	export: { ...sourceConfig.export, targets: [] },
	traktor: undefined,
	tools: { normalize: NORMALIZER },
});

class MusicAgent extends Chart {
	constructor(app: App) {
		super(app, "music-agent", { namespace: "music-agent" });

		new kplus.Namespace(this, "namespace", { metadata: { name: "music-agent" } });
		const config = new kplus.ConfigMap(this, "config", { data: { "config.toml": podConfig } });
		const llamaCa = new kplus.ConfigMap(this, "llama-ca", { data: { [LLAMA_CA_FILE]: llamaCert } });
		const secret = kplus.Secret.fromSecretName(this, "credentials", "music-agent-credentials");

		const data = new kplus.PersistentVolumeClaim(this, "data", {
			storage: Size.gibibytes(DATA_SIZE_GIB),
			accessModes: [kplus.PersistentVolumeAccessMode.READ_WRITE_ONCE],
		});
		const set = new kplus.StatefulSet(this, "agent", {
			replicas: 1,
			terminationGracePeriod: Duration.seconds(STOP_GRACE_SECONDS),
			securityContext: { ensureNonRoot: false },
			containers: [{
				name: "harness",
				image: process.env.IMAGE ?? "music-agent-harness:dev",
				imagePullPolicy: kplus.ImagePullPolicy.IF_NOT_PRESENT,
				ports: [{ number: HARNESS_PORT, name: "http" }, { number: SLSK_PORT, name: "soulseek" }],
				securityContext: { ensureNonRoot: false, readOnlyRootFilesystem: false, allowPrivilegeEscalation: false },
				envVariables: {
					STATE_DB: kplus.EnvValue.fromValue(`${DATA_DIR}/agent.sqlite`),
					CROSSROADS_PICKS: kplus.EnvValue.fromValue(`${DATA_DIR}/crossroads-picks.jsonl`),
					MUSIC_AGENT_CONFIG: kplus.EnvValue.fromValue("/etc/music-agent/config.toml"),
					HTTP_PORT: kplus.EnvValue.fromValue(String(HARNESS_PORT)),
					SLSK_LISTEN_PORT: kplus.EnvValue.fromValue(String(SLSK_PORT)),
					NODE_EXTRA_CA_CERTS: kplus.EnvValue.fromValue(`${LLAMA_CA_DIR}/${LLAMA_CA_FILE}`),
					...(process.env.LLAMA_URL ? { LLAMA_URL: kplus.EnvValue.fromValue(process.env.LLAMA_URL) } : {}),
				},
				envFrom: [kplus.Env.fromSecret(secret)],
			}],
		});
		const agent = set.containers[0];
		agent.mount("/etc/music-agent", kplus.Volume.fromConfigMap(this, "config-volume", config));
		agent.mount(LLAMA_CA_DIR, kplus.Volume.fromConfigMap(this, "llama-ca-volume", llamaCa));
		agent.mount(DATA_DIR, kplus.Volume.fromPersistentVolumeClaim(this, "data-volume", data));
		const candidates = [lanes.staging, lanes.lossless, lanes.lossy, lanes.state, dirname(lanes.peers)];
		const hostDirs = candidates.filter((path, index) =>
			candidates.indexOf(path) === index && !candidates.some((other) => path.startsWith(`${other}/`)));
		for (const [index, path] of hostDirs.entries()) {
			const type = kplus.HostPathVolumeType.DIRECTORY_OR_CREATE;
			agent.mount(path, kplus.Volume.fromHostPath(this, `host-${index}`, `host-${index}`, { path, type }));
		}
		agent.mount(taxonomy, kplus.Volume.fromHostPath(this, "taxonomy-volume", "taxonomy", { path: taxonomy, type: kplus.HostPathVolumeType.FILE }), { readOnly: true });

		new kplus.Service(this, "harness-service", {
			type: kplus.ServiceType.NODE_PORT,
			selector: set,
			ports: [
				{ name: "http", port: HARNESS_PORT, targetPort: HARNESS_PORT, nodePort: HARNESS_NODE_PORT },
				{ name: "soulseek", port: SLSK_PORT, targetPort: SLSK_PORT, nodePort: SLSK_PORT },
			],
		});
	}
}

function required(name: string, hint: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set: ${hint}`);
	return value;
}

const app = new App();
new MusicAgent(app);
app.synth();
