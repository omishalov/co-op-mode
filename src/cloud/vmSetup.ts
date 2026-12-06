import { normalizeRelayUrl } from '../protocol.ts';
import type { VmProvider } from './provider.ts';

/*
  Setting up a room's machine, through nothing but commands run in it. The secrets (the room's token for the model
  proxy, and the key to the room's Cloud seat) travel only in a command's standard input, which a provider such as Boat
  does not keep in its history, and land in files only the machine's user can read.

  What runs on the machine afterwards is one systemd service, written the way Boat's guide writes one
  (https://docs.boat.dev/long-running-tasks/always-on-services.md): enabled, so that it starts again whenever the
  machine is started again, and restarted if it stops.
*/

/** The service that runs the room's host on its machine. */
export const SERVICE = 'co-op-mode-host';

export interface MachineSpec {
  /** The relay, as the app connects to it (wss://...), and the same address over https for downloading the app. */
  relayUrl: string;
  roomId: string;
  /** The key to the room's Cloud seat. */
  hostKey: string;
  /** The room's token for the model proxy, and the proxy's address (…/model). */
  token: string;
  proxyUrl: string;
  /** The most the room may spend in any 24 hours, which the host checks before each turn too. */
  limitUsd: number;
}

/** What has to be on the machine, and the app from the relay. Safe to run again: a machine set up halfway is set up again. */
const PREPARE = `set -eu
command -v node >/dev/null 2>&1 || { echo 'Node.js is not installed on this machine.' >&2; exit 3; }
command -v git >/dev/null 2>&1 || { echo 'git is not installed on this machine.' >&2; exit 3; }
command -v curl >/dev/null 2>&1 || { echo 'curl is not installed on this machine.' >&2; exit 3; }
if ! command -v claude >/dev/null 2>&1; then sudo -n npm install -g @anthropic-ai/claude-code >/dev/null; fi
mkdir -p "$HOME/.co-op-mode/app" "$HOME/.co-op-mode-cloud"
chmod 700 "$HOME/.co-op-mode" "$HOME/.co-op-mode-cloud"
curl -fsSL "$CO_OP_MODE_APP_URL" -o "$HOME/.co-op-mode/app/co-op-mode.cjs.download"
mv -f "$HOME/.co-op-mode/app/co-op-mode.cjs.download" "$HOME/.co-op-mode/app/co-op-mode.cjs"
sudo -n mkdir -p /workspace /uploads
sudo -n chown "$(id -u):$(id -g)" /workspace /uploads
`;

/** Writes one file from standard input, readable by the machine's user only. The name is fixed here, never given. */
const writeFile = (path: string): string => `set -eu\numask 077\nmkdir -p "$(dirname "${path}")"\ncat > "${path}.new"\nmv -f "${path}.new" "${path}"\n`;

/** The service, written with the machine's own paths and user. The values come in variables, which are checked first. */
const SERVICE_SCRIPT = `set -eu
node_bin=$(command -v node)
sudo -n tee /etc/systemd/system/${SERVICE}.service >/dev/null <<UNIT
[Unit]
Description=Co-op Mode, the host for one room
After=network-online.target
Wants=network-online.target

[Service]
User=$(id -un)
WorkingDirectory=$HOME
EnvironmentFile=$HOME/.co-op-mode-cloud/host.env
ExecStart=$node_bin $HOME/.co-op-mode/app/co-op-mode.cjs host --machine --no-open --data $HOME/.co-op-mode --relay $CO_OP_MODE_RELAY --room $CO_OP_MODE_ROOM --name Cloud --limit $CO_OP_MODE_LIMIT
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
sudo -n systemctl daemon-reload
sudo -n systemctl enable ${SERVICE} >/dev/null 2>&1
sudo -n systemctl restart ${SERVICE}
`;

/** The environment the host runs in: where the model is, the room's token as its key, and nothing sent anywhere else. */
export function hostEnv(spec: Pick<MachineSpec, 'token' | 'proxyUrl'>): string {
  return [
    `ANTHROPIC_BASE_URL=${spec.proxyUrl}`,
    `ANTHROPIC_API_KEY=${spec.token}`,
    // Version checks, telemetry and auto-updates: none of it is needed, and none of it goes through the proxy.
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
    'DISABLE_AUTOUPDATER=1',
    '',
  ].join('\n');
}

/** The app's settings on the machine: its name in the room, and its seat. */
export function hostConfig(spec: Pick<MachineSpec, 'roomId' | 'hostKey' | 'relayUrl'>): string {
  return JSON.stringify(
    {
      name: 'Cloud',
      memberKeys: { [spec.roomId]: spec.hostKey },
      // The seat is offered only to the relay it was noted for, written the way the app writes relay addresses.
      rooms: { [spec.roomId]: { relay: normalizeRelayUrl(spec.relayUrl), code: spec.roomId, repo: null, people: [], model: null, lastUsed: null } },
    },
    null,
    2,
  );
}

/** The https address that the relay hands the app out at. */
export const relayHttp = (relayUrl: string): string => relayUrl.replace(/^ws/, 'http').replace(/\/ws\/?$/, '');

/**
 * Sets up a room's machine and starts its host. Run when the machine is made, and again whenever its token is replaced.
 * Throws with what went wrong, for the status page; nothing secret is in what it says.
 */
export async function setUpMachine(provider: VmProvider, vmId: string, spec: MachineSpec): Promise<void> {
  // The values written into the service are checked here, so that none of them can be read as more than one word.
  if (!/^[a-z0-9]{4}(-[a-z0-9]{4}){1,2}$/.test(spec.roomId)) throw new Error('That is not a room id.');
  if (!/^wss?:\/\/[A-Za-z0-9.:\-\[\]]+(\/[A-Za-z0-9._~\-/]*)?$/.test(spec.relayUrl)) throw new Error('The relay address has characters that cannot go into a service file.');
  if (!(spec.limitUsd > 0 && spec.limitUsd < 100_000)) throw new Error('The room needs a daily limit.');
  const step = async (what: string, command: string, opts: { env?: Record<string, string>; stdin?: string; timeoutSeconds?: number }) => {
    const done = await provider.run(vmId, command, opts);
    if (done.exitCode !== 0) {
      const said = `${done.stderr || done.stdout}`.trim().split('\n').slice(-3).join(' ').slice(0, 400);
      throw new Error(`${what} failed on the machine${done.timedOut ? ' (it took too long)' : ''}: ${said || `exit ${done.exitCode}`}`);
    }
  };
  await step('Preparing', PREPARE, { env: { CO_OP_MODE_APP_URL: `${relayHttp(spec.relayUrl)}/app/co-op-mode.cjs` }, timeoutSeconds: 600 });
  await step('Writing the host environment', writeFile('$HOME/.co-op-mode-cloud/host.env'), { stdin: hostEnv(spec), timeoutSeconds: 60 });
  await step("Writing the host's seat", writeFile('$HOME/.co-op-mode/config.json'), { stdin: hostConfig(spec), timeoutSeconds: 60 });
  await step('Starting the host', SERVICE_SCRIPT, {
    env: { CO_OP_MODE_RELAY: spec.relayUrl, CO_OP_MODE_ROOM: spec.roomId, CO_OP_MODE_LIMIT: String(Math.round(spec.limitUsd * 100) / 100) },
    timeoutSeconds: 120,
  });
}
