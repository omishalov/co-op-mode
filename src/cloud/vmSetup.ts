import { ROOM_LAUNCHER, ROOM_MODEL_ENV } from '../client/workspace/roomUser.ts';
import { normalizeRelayUrl } from '../protocol.ts';
import type { VmProvider } from './provider.ts';

/*
  Setting up a room's machine, through nothing but commands run in it by the provider's command API, as the machine's
  own administrator (Boat's "user", who has sudo). The secrets (the room's token for the model proxy, and the key to the
  room's Cloud seat) travel only in a command's standard input, which a provider such as Boat does not keep in its
  history.

  The machine gets two users of its own, and the room runs as the one that can reach nothing of the other's:

  - coop-host runs the app, as the room's host: one systemd service, written the way Boat's guide writes one
    (https://docs.boat.dev/long-running-tasks/always-on-services.md), enabled so that it starts again whenever the
    machine is started again, and restarted if it stops. It alone can read the room's seat, its own environment file
    and the app's data folder. Its one use of sudo is to start a program as coop-room, through the launcher.
  - coop-room runs Claude Code and every command Claude Code runs, which other people asked for and which a web page
    can steer. It has no sudo, no password, no group but its own, and its programs run with no_new_privs, so neither
    sudo nor any set-user-ID program gives them more. Its home, /workspace and /uploads are its own. The one secret it
    can read is the room's token for the model proxy, which Claude Code needs and so cannot be hidden from what it
    runs; it spends only this room's limit, and is replaced each time the machine is set up.

  The launcher (ROOM_LAUNCHER_SCRIPT) is how the host starts anything as coop-room: sudo lets coop-host run it as
  coop-room and nothing else. It starts the program with nothing of the host's environment.

  Every step here is safe to run again: a machine set up halfway, or set up before, is set up again.
*/

/** The service that runs the room's host on its machine. */
export const SERVICE = 'co-op-mode-host';
/** The machine's two users: the host's app runs as one, everything the room runs as the other. */
export const HOST_USER = 'coop-host';
export const ROOM_USER = 'coop-room';

/** Where the setup puts things on the machine. */
export const PLACES = {
  /** The app. Anyone may read it (the room's tool server is the app too); only the host may change it, as it updates itself. */
  app: '/opt/co-op-mode/co-op-mode.cjs',
  hostHome: `/home/${HOST_USER}`,
  /** The app's data, with the room's seat in config.json. The host's alone. */
  hostData: `/home/${HOST_USER}/.co-op-mode`,
  seat: `/home/${HOST_USER}/.co-op-mode/config.json`,
  hostEnv: `/home/${HOST_USER}/.co-op-mode-cloud/host.env`,
  roomHome: `/home/${ROOM_USER}`,
  /** The launcher, and beside it the room's way to the model: root's, and readable by the room's user. */
  launcher: ROOM_LAUNCHER,
  roomEnv: ROOM_MODEL_ENV,
  sudoers: '/etc/sudoers.d/co-op-mode',
  unit: `/etc/systemd/system/${SERVICE}.service`,
} as const;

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
  /**
   * The cloud service's git proxy (…/git), when the service has the GitHub App: a room whose repository goes through the
   * app fetches and pushes there, with the room's token, which git asks the launcher for. Nothing secret.
   */
  gitProxyUrl?: string | null;
}

/**
 * The launcher. sudo lets the host run it as the room's user, and nothing else (see SUDOERS). It is root's, and
 * reads nothing the room's user can change but its own arguments.
 */
export const ROOM_LAUNCHER_SCRIPT = `#!/bin/sh
# Co-op Mode: starts one program as the room's own user. The room's host starts this through sudo, the one thing it
# may run with sudo (see ${PLACES.sudoers}). Written by the cloud service's setup; only root can change it.
#
#   room [--model] [--cwd <folder>] [NAME=value ...] -- <program> [<argument> ...]
#   room --git-credential get
#
# The program gets nothing of the host's environment: only the room user's HOME, USER, LOGNAME and SHELL, a plain
# PATH, the variables named here, and with --model the room's way to the model, from room.env beside this file. It
# runs with no_new_privs, so neither it nor anything it starts can gain privileges, through sudo or anything else.
#
# With --git-credential it is git's credential helper for the cloud service's git proxy, which the host's git asks for
# one command at a time: to "get", for the cloud service's own address and no other, it answers with the room's token
# from room.env. It starts nothing and writes nothing.
set -eu
here=$(dirname "$0")
me=$(id -un)
[ "$me" = ${ROOM_USER} ] || { echo "room: this runs as ${ROOM_USER} only, not as $me" >&2; exit 126; }
model=
dir=$HOME
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model=1; shift ;;
    --cwd) [ $# -ge 2 ] || exit 2; dir=$2; shift 2 ;;
    --git-credential)
      [ "\${2:-}" = get ] || exit 0
      base=
      token=
      while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in ANTHROPIC_BASE_URL=*) base=\${line#ANTHROPIC_BASE_URL=} ;; ANTHROPIC_API_KEY=*) token=\${line#ANTHROPIC_API_KEY=} ;; esac
      done < "$here/room.env"
      host=\${base#*://}
      host=\${host%%/*}
      asked=
      while IFS= read -r line; do
        [ -n "$line" ] || break
        case "$line" in host=*) asked=\${line#host=} ;; esac
      done
      [ -n "$token" ] && [ -n "$host" ] && [ "$asked" = "$host" ] || exit 0
      printf 'username=${ROOM_USER}\\npassword=%s\\n' "$token"
      exit 0 ;;
    *) break ;;
  esac
done
# The variables are checked, and setpriv takes the place of the "--" that ends them.
sp=$(command -v setpriv)
first=1
vars=1
for a in "$@"; do
  if [ -n "$first" ]; then set --; first=; fi
  if [ -n "$vars" ]; then
    if [ "$a" = -- ]; then vars=; set -- "$@" "$sp" --no-new-privs --; continue; fi
    case "\${a%%=*}" in ''|[0-9]*|*[!A-Za-z0-9_]*|ANTHROPIC_*|LD_*) echo "room: $a is not allowed" >&2; exit 2 ;; esac
    case "$a" in *=*) ;; *) echo "room: $a is not NAME=value" >&2; exit 2 ;; esac
  fi
  set -- "$@" "$a"
done
[ -z "$vars" ] || { echo "room: no program after --" >&2; exit 2; }
if [ -n "$model" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ANTHROPIC_BASE_URL=*|ANTHROPIC_API_KEY=*|CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=*|DISABLE_AUTOUPDATER=*) set -- "$line" "$@" ;; esac
  done < "$here/room.env"
fi
umask 077
cd "$dir"
exec env -i "HOME=$HOME" "USER=$me" "LOGNAME=$me" "SHELL=/bin/bash" "LANG=C.UTF-8" "PATH=/usr/local/bin:/usr/bin:/bin" "$@"
`;

/**
 * What sudo allows on top of what the machine already had: the host may run the launcher as the room's user, and
 * nothing else; sudo starts it with a clean environment and lets the host set none. The room's user is given nothing.
 */
export const SUDOERS = `# Co-op Mode, written by the cloud service's setup (see docs/cloud.md). The room's host may start one program as the
# room's own user, and nothing else. The room's user may run nothing with sudo.
Defaults!${PLACES.launcher} env_reset, !setenv
${HOST_USER} ALL=(${ROOM_USER}) NOPASSWD: ${PLACES.launcher}
`;

/** What has to be on the machine, the two users, their folders, and the app from the relay. */
const PREPARE = `set -eu
for program in node git curl sudo; do
  command -v "$program" >/dev/null 2>&1 || { echo "$program is not installed on this machine." >&2; exit 3; }
done
sudo -n sh -c 'for p in useradd usermod visudo setpriv passwd getent; do command -v "$p" >/dev/null 2>&1 || { echo "$p is not installed on this machine." >&2; exit 3; }; done'
if ! command -v claude >/dev/null 2>&1; then sudo -n npm install -g @anthropic-ai/claude-code >/dev/null; fi

# The two users. Each is in its own group and no other, has no password, and gets no sudo from this.
for who in ${HOST_USER} ${ROOM_USER}; do
  if ! id -u "$who" >/dev/null 2>&1; then
    if [ "$who" = ${HOST_USER} ]; then kind=--system; shell=/usr/sbin/nologin; else kind=; shell=/bin/bash; fi
    if getent group "$who" >/dev/null 2>&1; then group="--gid $who"; else group=--user-group; fi
    sudo -n useradd $kind $group --create-home --home-dir "/home/$who" --shell "$shell" "$who"
  fi
  sudo -n usermod --groups '' "$who"
  sudo -n mkdir -p "/home/$who"
  sudo -n chown "$who:$who" "/home/$who"
  sudo -n chmod 700 "/home/$who"
done
# An account with an empty password could be entered with su by anyone on the machine. None is left so.
for who in root "$(id -un)" ${HOST_USER} ${ROOM_USER}; do
  case "$(sudo -n passwd --status "$who" 2>/dev/null | cut -d' ' -f2)" in NP) sudo -n passwd --lock "$who" >/dev/null ;; esac
done
# Nothing the room's user schedules runs later by itself, outside the room's host.
for list in /etc/cron.deny /etc/at.deny; do
  sudo -n sh -c 'grep -qx ${ROOM_USER} "$1" 2>/dev/null || echo ${ROOM_USER} >> "$1"' sh "$list"
done

# The host's folders: its data, with the room's seat, and its environment. Closed to everyone else.
sudo -n mkdir -p ${PLACES.hostData} /home/${HOST_USER}/.co-op-mode-cloud
sudo -n chown ${HOST_USER}:${HOST_USER} ${PLACES.hostData} /home/${HOST_USER}/.co-op-mode-cloud
sudo -n chmod 700 ${PLACES.hostData} /home/${HOST_USER}/.co-op-mode-cloud
# The room's own files: the repository and what people attach. Its user's alone.
sudo -n mkdir -p /workspace /uploads
sudo -n chown ${ROOM_USER}:${ROOM_USER} /workspace /uploads
sudo -n chmod 700 /workspace /uploads
# The launcher's folder, root's.
sudo -n mkdir -p /usr/local/libexec/co-op-mode
sudo -n chown root:root /usr/local/libexec/co-op-mode
sudo -n chmod 755 /usr/local/libexec/co-op-mode

# The app, from the relay. Anyone may read it; only the host may change it.
sudo -n mkdir -p /opt/co-op-mode
sudo -n chown ${HOST_USER}:${HOST_USER} /opt/co-op-mode
sudo -n chmod 755 /opt/co-op-mode
download=$(mktemp)
trap 'rm -f "$download"' EXIT
curl -fsSL "$CO_OP_MODE_APP_URL" -o "$download"
sudo -n cp "$download" ${PLACES.app}.download
sudo -n chown ${HOST_USER}:${HOST_USER} ${PLACES.app}.download
sudo -n chmod 644 ${PLACES.app}.download
sudo -n mv -f ${PLACES.app}.download ${PLACES.app}
`;

/**
 * Puts one file in place from standard input: written new beside it, given its owner and mode, checked if need be,
 * and only then moved over the old one. The values are fixed here, never given.
 */
const placeFile = (path: string, owner: string, mode: string, check = ''): string => `set -eu
sudo -n mkdir -p "$(dirname ${path})"
sudo -n sh -c 'umask 077 && cat > "$1"' sh ${path}.new
sudo -n chown ${owner} ${path}.new
sudo -n chmod ${mode} ${path}.new
${check}sudo -n mv -f ${path}.new ${path}
`;

/**
 * Checks, on the machine itself, that the room is kept apart, before the host is started: anything wrong here, such as
 * an image whose sudo rules reach everyone, stops the setup with what it found.
 */
const CHECK = `set -eu
launcher=${PLACES.launcher}
apart() { echo "The room's user is not kept apart on this machine: $*" >&2; exit 4; }
for who in ${HOST_USER} ${ROOM_USER}; do
  [ "$(id -nG "$who")" = "$who" ] || apart "$who is in other groups: $(id -nG "$who")"
done
said=$(sudo -n -l -U ${ROOM_USER} 2>&1 || true)
case "$said" in *"is not allowed to run sudo"*) ;; *) apart "sudo lets ${ROOM_USER} run: $said" ;; esac
rules=$(sudo -n -l -U ${HOST_USER} 2>&1 | sed -n '/may run the following commands/,$p' | tail -n +2 | sed 's/^ *//')
[ "$rules" = "(${ROOM_USER}) NOPASSWD: $launcher" ] || apart "sudo lets ${HOST_USER} run more than the launcher: $rules"
# Through the host's own way in, as the room's programs will run.
as_room() { sudo -n -u ${HOST_USER} -- sudo -n -u ${ROOM_USER} -- "$launcher" "PATH=$PATH" -- "$@"; }
[ "$(as_room id -un)" = ${ROOM_USER} ] || apart "the launcher does not run programs as ${ROOM_USER}"
for f in ${PLACES.seat} ${PLACES.hostEnv}; do
  if as_room cat "$f" >/dev/null 2>&1; then apart "its programs can read $f"; fi
done
if as_room ls ${PLACES.hostData} >/dev/null 2>&1; then apart "its programs can list ${PLACES.hostData}"; fi
if as_room sudo -n true >/dev/null 2>&1; then apart "its programs can use sudo"; fi
[ "$(sudo -n -u ${HOST_USER} -- sudo -n -u ${ROOM_USER} -- "$launcher" --model "PATH=$PATH" -- sh -c 'printf %s "\${ANTHROPIC_API_KEY:+yes}"')" = yes ] || apart "the room's token does not reach Claude Code"
# git's credential helper answers for the cloud service's own address, and for no other.
own=$(sudo -n sed -n 's/^ANTHROPIC_BASE_URL=//p' ${PLACES.roomEnv})
own=\${own#*://}
own=\${own%%/*}
credential() { printf 'protocol=https\\nhost=%s\\n\\n' "$1" | sudo -n -u ${HOST_USER} -- sudo -n -u ${ROOM_USER} -- "$launcher" --git-credential get; }
case "$(credential "$own")" in *password=?*) ;; *) apart "git cannot get the room's token for the cloud service" ;; esac
[ -z "$(credential github.com)" ] || apart "git would be given the room's token for another address"
`;

/** The service, written with the machine's own node. The values come in variables, which are checked first. */
const SERVICE_SCRIPT = `set -eu
node_bin=$(command -v node)
sudo -n -u ${HOST_USER} -- "$node_bin" -e 0 || { echo "${HOST_USER} cannot run $node_bin." >&2; exit 3; }
sudo -n tee ${PLACES.unit} >/dev/null <<UNIT
[Unit]
Description=Co-op Mode, the host for one room
After=network-online.target
Wants=network-online.target

[Service]
User=${HOST_USER}
Group=${HOST_USER}
UMask=0077
WorkingDirectory=${PLACES.hostHome}
EnvironmentFile=${PLACES.hostEnv}
ExecStart=$node_bin ${PLACES.app} host --machine --no-open --data ${PLACES.hostData} --relay $CO_OP_MODE_RELAY --room $CO_OP_MODE_ROOM --name Cloud --limit $CO_OP_MODE_LIMIT
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
sudo -n systemctl daemon-reload
sudo -n systemctl enable ${SERVICE} >/dev/null 2>&1
sudo -n systemctl restart ${SERVICE}
`;

/**
 * The host's environment: which user the room runs as, and, when the cloud service has the GitHub App, where its git
 * proxy is. Nothing secret: the host holds no credential at all, for the model or for git.
 */
export function hostEnv(spec: Pick<MachineSpec, 'gitProxyUrl'> = {}): string {
  return [`CO_OP_MODE_ROOM_USER=${ROOM_USER}`, ...(spec.gitProxyUrl ? [`CO_OP_MODE_GIT_PROXY=${spec.gitProxyUrl}`] : []), ''].join('\n');
}

/**
 * The room's way to the model, which the launcher gives Claude Code and only Claude Code: where the model is, the
 * room's token as its key, and nothing sent anywhere else.
 */
export function roomEnv(spec: Pick<MachineSpec, 'token' | 'proxyUrl'>): string {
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

/** The steps, in order, each one command on the machine. Exported for the tests, which look at what is sent. */
export function setupSteps(spec: MachineSpec): { what: string; command: string; env?: Record<string, string>; stdin?: string; timeoutSeconds: number }[] {
  return [
    { what: 'Preparing', command: PREPARE, env: { CO_OP_MODE_APP_URL: `${relayHttp(spec.relayUrl)}/app/co-op-mode.cjs` }, timeoutSeconds: 600 },
    { what: "Writing the room's launcher", command: placeFile(PLACES.launcher, 'root:root', '755'), stdin: ROOM_LAUNCHER_SCRIPT, timeoutSeconds: 60 },
    {
      what: 'Writing the rule for sudo',
      // A rule sudo cannot read would leave sudo refusing everything on the machine, the provider's commands too.
      command: placeFile(PLACES.sudoers, 'root:root', '440', `sudo -n visudo -cf ${PLACES.sudoers}.new >/dev/null\n`),
      stdin: SUDOERS,
      timeoutSeconds: 60,
    },
    { what: "Writing the room's way to the model", command: placeFile(PLACES.roomEnv, `root:${ROOM_USER}`, '640'), stdin: roomEnv(spec), timeoutSeconds: 60 },
    { what: 'Writing the host environment', command: placeFile(PLACES.hostEnv, `${HOST_USER}:${HOST_USER}`, '600'), stdin: hostEnv(spec), timeoutSeconds: 60 },
    { what: "Writing the host's seat", command: placeFile(PLACES.seat, `${HOST_USER}:${HOST_USER}`, '600'), stdin: hostConfig(spec), timeoutSeconds: 60 },
    { what: 'Checking that the room is kept apart', command: CHECK, timeoutSeconds: 120 },
    {
      what: 'Starting the host',
      command: SERVICE_SCRIPT,
      env: { CO_OP_MODE_RELAY: spec.relayUrl, CO_OP_MODE_ROOM: spec.roomId, CO_OP_MODE_LIMIT: String(Math.round(spec.limitUsd * 100) / 100) },
      timeoutSeconds: 120,
    },
  ];
}

/**
 * Sets up a room's machine and starts its host. Run when the machine is made, and again whenever its token is replaced.
 * Throws with what went wrong, for the status page; nothing secret is in what it says.
 */
export async function setUpMachine(provider: VmProvider, vmId: string, spec: MachineSpec): Promise<void> {
  // The values written into the service are checked here, so that none of them can be read as more than one word.
  if (!/^[a-z0-9]{4}(-[a-z0-9]{4}){1,2}$/.test(spec.roomId)) throw new Error('That is not a room id.');
  if (!/^wss?:\/\/[A-Za-z0-9.:\-\[\]]+(\/[A-Za-z0-9._~\-/]*)?$/.test(spec.relayUrl)) throw new Error('The relay address has characters that cannot go into a service file.');
  if (!(spec.limitUsd > 0 && spec.limitUsd < 100_000)) throw new Error('The room needs a daily limit.');
  if (spec.gitProxyUrl && !/^https?:\/\/[A-Za-z0-9.:\-\[\]]+(\/[A-Za-z0-9._~\-/]*)?$/.test(spec.gitProxyUrl)) throw new Error('The git proxy address has characters that cannot go into the host\'s environment.');
  for (const step of setupSteps(spec)) {
    const done = await provider.run(vmId, step.command, { env: step.env, stdin: step.stdin, timeoutSeconds: step.timeoutSeconds });
    if (done.exitCode !== 0) {
      const said = `${done.stderr || done.stdout}`.trim().split('\n').slice(-3).join(' ').slice(0, 400);
      throw new Error(`${step.what} failed on the machine${done.timedOut ? ' (it took too long)' : ''}: ${said || `exit ${done.exitCode}`}`);
    }
  }
}
