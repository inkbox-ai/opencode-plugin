#!/usr/bin/env bash
# End-to-end install smoke test: pack the plugin, install the tarball into a
# throwaway opencode project, and load it through opencode's real plugin
# loader (Bun runtime, real dependency resolution). Verifies what unit tests
# cannot: the default-export shape, package resolution, and that the tool map
# registers under the actual host.
#
# Requires the `opencode` CLI on PATH. Exits non-zero on any failure.
set -euo pipefail
unset OPENCODE_CONFIG_CONTENT OPENCODE_CONFIG OPENCODE_CONFIG_DIR

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${SMOKE_PORT:-14096}"
MODEL_PORT="${SMOKE_MODEL_PORT:-14098}"
WORKDIR="$(mktemp -d)"
SMOKE_STATE_DIR="$(mktemp -d)"
# Minimum/latest hosts must never share or migrate the operator's native database.
export XDG_DATA_HOME="$SMOKE_STATE_DIR/xdg-data"
export XDG_CONFIG_HOME="$SMOKE_STATE_DIR/xdg-config"
export XDG_CACHE_HOME="$SMOKE_STATE_DIR/xdg-cache"
export XDG_STATE_HOME="$SMOKE_STATE_DIR/xdg-state"
MARKER="$WORKDIR/loaded.json"
cleanup() {
  kill "${LOAD_PID:-}" "${MOCK_PID:-}" "${SERVE_PID:-}" 2>/dev/null || true
  # A host that ignores SIGTERM must not hang the job.
  for _ in $(seq 1 20); do
    kill -0 "${MOCK_PID:-}" 2>/dev/null || kill -0 "${SERVE_PID:-}" 2>/dev/null || break
    sleep 0.5
  done
  kill -9 "${MOCK_PID:-}" "${SERVE_PID:-}" 2>/dev/null || true
  wait "${MOCK_PID:-}" "${SERVE_PID:-}" 2>/dev/null || true
  if [ "${KEEP_SMOKE_FILES:-}" = "1" ]; then
    echo "Fixture directories: $WORKDIR $SMOKE_STATE_DIR"
  else
    rm -rf "$WORKDIR" "$SMOKE_STATE_DIR"
  fi
}
trap cleanup EXIT

command -v opencode >/dev/null || { echo "SKIP: opencode CLI not installed"; exit 0; }

echo "==> building and packing"
cd "$ROOT"
npm run -s build
TARBALL="$ROOT/$(npm pack --silent | tail -1)"

echo "==> creating throwaway project in $WORKDIR"
cd "$WORKDIR"
git init -q .
printf 'node_modules/\nnative-*-state/\nslack-upload.json\n' > .gitignore
git -c user.name='Synthetic fixture' -c user.email='fixture@example.test' commit -q --allow-empty -m 'Synthetic native host fixture'
npm init -y >/dev/null
if [ -z "${INKBOX_SDK_PATH:-}" ]; then
  SDK_DIR="$(cd "$ROOT" && node --input-type=module -e 'import {fileURLToPath} from "node:url"; import {dirname,resolve} from "node:path"; console.log(resolve(dirname(fileURLToPath(import.meta.resolve("@inkbox/sdk"))),".."))')"
  INKBOX_SDK_PATH="$WORKDIR/$(npm pack --ignore-scripts "$SDK_DIR" --pack-destination "$WORKDIR" --silent | tail -1)"
fi
if [ -n "${INKBOX_SDK_PATH:-}" ]; then
  npm install --silent "$INKBOX_SDK_PATH" "$TARBALL"
else
  npm install --silent "$TARBALL"
fi

# Resolve the SDK through the actual installed plugin, not the test harness.
node --input-type=module - "$WORKDIR/node_modules/@inkbox/opencode-plugin/dist/client.js" <<'JS'
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const probe = new URL('./sdk-capability-probe.mjs', pathToFileURL(process.argv[2]));
writeFileSync(probe, 'import { AgentIdentity } from "@inkbox/sdk"; export const supported = typeof AgentIdentity.prototype.getWhatsAppLimits === "function";', {flag:'wx'});
try { assert.equal((await import(probe.href)).supported,true); }
finally { unlinkSync(probe); }
JS

mkdir -p .opencode/plugins
# The wrapper loads the packaged plugin exactly as opencode would, then drops
# a marker recording the registered tool names so this script can assert on it.
cat > .opencode/plugins/smoke.ts <<EOF
import InkboxPlugin from "@inkbox/opencode-plugin";
import { writeFileSync } from "node:fs";

export default async (input: any) => {
  const hooks = await InkboxPlugin(input, { gateway: { enabled: false, slackEnabled: true, imessageThreadedReplies: true }, tools: { enable: ["inkbox_credentials_get_secret"] } });
  writeFileSync("$MARKER", JSON.stringify({ tools: Object.keys(hooks.tool ?? {}) }));
  const {RemoteTools}=await import("$WORKDIR/node_modules/@inkbox/opencode-plugin/dist/remote-tools.js");
  const {resolveConfig}=await import("$WORKDIR/node_modules/@inkbox/opencode-plugin/dist/config.js");
  const relay=new RemoteTools({getClient:async()=>({_apiKey:'synthetic',_baseUrl:'http://127.0.0.1:$MODEL_PORT',whoami:async()=>({authSubtype:'api_key.agent_scoped.claimed'})}),getIdentity:async()=>({id:'synthetic'})},resolveConfig({outbound:{approval:'ask',askTimeoutMs:10000}}),input.client,input.directory,'$WORKDIR/native-remote-state');
  Object.assign(hooks.tool,relay.wrap({}));
  const before=hooks['tool.execute.before'];
  hooks['tool.execute.before']=async(input,output)=>{await before?.(input,output);relay.before(input,output);};
  const dispose=hooks.dispose;
  hooks.dispose=async()=>{relay.close();await dispose?.();};
  // Synthetic host contract: real native tool context + real plugin upload helper,
  // with an in-memory provider boundary. Never touches a real identity or Slack workspace.
  const { uploadSlackFile } = await import("$WORKDIR/node_modules/@inkbox/opencode-plugin/dist/slack-upload.js");
  const { createStateStore } = await import("$WORKDIR/node_modules/@inkbox/opencode-plugin/dist/gateway/state.js");
  hooks.tool.inkbox_slack_upload_file.execute = async (args: any, ctx: any) => {
    const result = await uploadSlackFile({
      opencode: input.client, store: createStateStore("$WORKDIR/native-slack-state"), enabled: () => true, approve: async () => {},
      runtime: { getIdentity: async () => ({ id: "synthetic-identity" }), getClient: async () => ({ slack: {
        listConnections: async () => ({ connections: [{ id: "connection", identityId: "synthetic-identity", status: "connected", workspaceId: "TWORKSPACE" }] }),
        uploadFile: async (_connection: string, request: any) => {
          await new Promise((resolve) => setTimeout(resolve, 800));
          writeFileSync("$WORKDIR/slack-upload.json", JSON.stringify(request));
          return { id: "upload-operation", status: "succeeded", fileId: "FUPLOAD", connectionId: "connection", conversationId: "CROOM" };
        }
      } }) } as any
    }, args, ctx);
    return JSON.stringify(result);
  };
  return hooks;
};
EOF

cat > opencode.json <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "permission": {"inkbox_remote_call":"ask"},
  "provider": { "mock": {
    "npm": "@ai-sdk/openai-compatible", "name": "Synthetic transport fixture",
    "options": { "baseURL": "http://127.0.0.1:$MODEL_PORT/v1" },
    "models": { "mock-model": { "name": "mock-model" } }
  } }
}
EOF

node "$ROOT/tests/live/mock-openai.mjs" "$MODEL_PORT" >"$WORKDIR/model.log" 2>&1 &
MOCK_PID=$!

# A cold host installs its own plugin package into the config and project
# directories before it loads any plugin, which can take minutes on some
# runners. Seed it so the wait below measures this plugin's load.
HOST_VERSION="$(opencode --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)"
SEED_DIR="$(mktemp -d)"
printf '{\n  "dependencies": {\n    "@opencode-ai/plugin": "%s"\n  }\n}\n' "$HOST_VERSION" >"$SEED_DIR/package.json"
if [ -n "$HOST_VERSION" ] && (cd "$SEED_DIR" && npm install --silent --no-audit --no-fund >/dev/null 2>&1); then
  for dir in "$XDG_CONFIG_HOME/opencode" "$WORKDIR/.opencode"; do
    mkdir -p "$dir" && cp -a "$SEED_DIR/." "$dir/"
  done
  echo "==> seeded host plugin package $HOST_VERSION"
else
  echo "==> host plugin package not seeded; the host installs it on first load"
fi
rm -rf "$SEED_DIR"

echo "==> starting opencode serve on port $PORT"
opencode serve --port "$PORT" >"$WORKDIR/serve.log" 2>&1 &
SERVE_PID=$!
STARTED=$SECONDS
host_alive() {
  kill -0 "$SERVE_PID" 2>/dev/null || { echo "FAIL: opencode serve exited early"; cat "$WORKDIR/serve.log"; exit 1; }
}
# The whole wait is capped; the plugin gets its own budget once the host listens.
TOTAL_SECONDS=360
LOAD_SECONDS=240
until (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; do
  host_alive
  [ $((SECONDS - STARTED)) -lt 60 ] || { echo "FAIL: opencode serve did not listen within 60s"; cat "$WORKDIR/serve.log"; exit 1; }
  sleep 1
done
# Plugin loading is lazy; the first project-scoped request triggers it and may
# block until loading finishes, so it runs in the background.
curl -s -m "$TOTAL_SECONDS" "http://127.0.0.1:$PORT/session?directory=$WORKDIR" >/dev/null 2>&1 &
LOAD_PID=$!
LISTENING=$SECONDS
until [ -f "$MARKER" ]; do
  host_alive
  if [ $((SECONDS - LISTENING)) -ge "$LOAD_SECONDS" ] || [ $((SECONDS - STARTED)) -ge "$TOTAL_SECONDS" ]; then
    echo "FAIL: plugin never loaded (no marker $((SECONDS - LISTENING))s after the host listened)"
    cat "$WORKDIR/serve.log"
    exit 1
  fi
  sleep 1
done
echo "==> plugin loaded $((SECONDS - LISTENING))s after the host listened"

TOOLS=$(node -e "const m=require('$MARKER'); console.log(m.tools.length); if(!m.tools.includes('inkbox_send_email')||!m.tools.includes('inkbox_doctor')||m.tools.filter(t=>t.startsWith('inkbox_slack_')).length!==8||!m.tools.includes('inkbox_get_imessage_thread')||!m.tools.includes('inkbox_credentials_get_secret')) process.exit(1);")
echo "==> plugin loaded with $TOOLS tools registered"

if grep -i "inkbox" "$WORKDIR/serve.log" | grep -iq "error"; then
  echo "FAIL: serve log mentions an inkbox error"
  grep -i "inkbox" "$WORKDIR/serve.log"
  exit 1
fi

echo "==> checking durable messaging against the real native host"
node "$ROOT/scripts/native-remote-v1.mjs" "$WORKDIR" "$PORT" "$MODEL_PORT"
node "$ROOT/scripts/native-host-contract.mjs" "$WORKDIR" "$PORT"
node "$ROOT/scripts/native-permission-contract.mjs" "$WORKDIR" "$PORT"
node "$ROOT/scripts/native-permission-handoff-contract.mjs" "$WORKDIR" "$PORT"
node "$ROOT/scripts/native-slack-contract.mjs" "$WORKDIR" "$PORT" "$MODEL_PORT"
echo "PASS: loader smoke and native messaging contract"
