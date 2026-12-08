# tiz0wn → Vetro bridge for Tizen 5.5

Persistent root on a Samsung Tizen 5.5 TV, with a file-based bridge that makes
Vetro see a working root agent on a platform it was never designed to support.

Vetro's root agent needs .NET and `crypto.generateKeyPairSync` (Node 10.12+).
Tizen 5.5 ships Node 4.4.3 and no .NET runtime — the native TCP agent can
never start. Without this bridge the TV reports `platformUnsupported` and every
root feature is dead.

---

## Tested hardware

| | |
|---|---|
| Model | UE55TU8005KXXC |
| Platform | NikeL (Tizen 5.5) |
| Firmware | T-NKLDEUC-2743.0 |
| Kernel | Linux 4.1.10 armv7l |
| Node.js | v4.4.3 |
| Vetro | 0.7.5 |
| Partition scheme | A/B (p18/p19), active: p18 |
| UEP | Armed — blocks all unsigned binary execution |
| dm-verity | Not in use (block devices writable) |

---

## Step-by-step root chain

### Step 1 — Initial code execution via Remote PC (CIFS)

Samsung's Remote PC feature uses `/mount.smb.sh` to mount a CIFS share. The
script builds a mount command from user-supplied credentials and passes it
through `bash -c "$UTIL $UTIL_OPT"` **without sanitization**.

Injecting shell metacharacters in the credential fields gives arbitrary command
execution as `uid=0`. One network trigger is enough — no USB, no kernel
exploit, no hardware mod.

The injected payload writes the boot hook and agent files to `/opt` (persistent
storage, mmcblk0p21, read-write).

### Step 2 — Dealing with UEP

Unsigned Execution Prevention (UEP) blocks **all** unsigned binary execution
regardless of privilege level. Even as `uid=0`:

```
cp /bin/sh /tmp/mysh && chmod +x /tmp/mysh && /tmp/mysh   # → EPERM
```

The verdict is per-inode, not per-path. Renaming or moving a file does not
help.

**Bypass**: content invocation. The kernel handler only inspects `execve` and
`PROT_EXEC` mmap requests. These two patterns are never checked:

```sh
sh -c "$(cat /path/to/script)"    # subshell reads file content as string
sh < /path/to/script              # stdin redirection
```

Every component in this chain — boot hook, agent, every job it runs — uses
content invocation exclusively. No unsigned binary is ever executed.

### Step 3 — Boot persistence

The rootfs on p18 is a compressed VDFS4 image (zlib-packed, read-only). Direct
file writes are impossible. But one file sits **uncompressed** at a known
block offset: `/etc/profile.d/bash_prompt_custom.sh`.

| | |
|---|---|
| File size | 776 bytes |
| Block offset on p18 | 1376472 |
| Byte offset | 1376472 × 512 = 704753664 |

The offset is derived from the official `platform.img` for this firmware
family. No runtime scanning or brute-force search.

**How the hook is written:**

A patched copy of the 776-byte file is prepared with this line prepended:

```sh
[ -f /opt/usr/share/tvroot/enable ]&&[ -z "$TIZ0WN_R" ]&&{ TIZ0WN_R=1;sh -c "$(cat /opt/usr/share/tvroot/boot)";};
```

Then written directly to the raw block device:

```sh
dd if=/opt/usr/share/tvroot/patch.bin of=/dev/mmcblk0p18 \
   bs=512 seek=1376472 conv=notrunc
```

The VDFS4 driver does not know the content changed — it serves the new bytes
verbatim at the next boot.

**How the hook fires at boot:**

```
tizen-system-env.service (uid=0)
  → source /etc/profile
    → for f in /etc/profile.d/*.sh; do source "$f"; done
      → bash_prompt_custom.sh runs our prepended line
```

The `$TIZ0WN_R` variable guard prevents double execution. The service runs
two `ExecStart` lines separated by `env -i` (which wipes all variables), so
without the guard the hook would fire twice.

**Safety**: if the flag file `/opt/usr/share/tvroot/enable` does not exist, the
hook is a no-op. The original content of the carrier file is backed up in
`/opt/usr/share/tvroot/carrier_backup.b64` before any modification.

### Step 4 — The tiz0wn agent

A shell-based job queue that runs as root on persistent storage:

```
/opt/usr/share/tvroot/
├── enable              # flag file — hook checks this before starting
├── boot                # boot script: creates dirs, starts agent
├── agent               # the agent (~270 lines of shell)
├── agent.pid           # running PID + start timestamp
├── agent.log           # log file
├── carrier_backup.b64  # backup of original p18 carrier blocks
├── platform.js.orig    # backup of Vetro's original platform.js
└── cmd/
    ├── in/             # 0777 — drop .sh job files here
    ├── run/            # job moves here during execution
    └── out/            # results: .txt (stdout) + .done (marker)
```

**Job lifecycle:**

1. A `.sh` file is dropped into `cmd/in/`
2. The agent atomically renames it into `cmd/run/` (prevents double pickup)
3. Executes via `sh -c "$(cat job)"` (content invocation — UEP safe)
4. Writes stdout to `cmd/out/<name>.txt` with framing:
   ```
   <<<TIZ0WN <name> start uptime=<n> uid=<n>
   <command output>
   <<<TIZ0WN <name> end rc=<exit_code>
   ```
5. Writes an empty `cmd/out/<name>.done` marker file

The agent also handles per-job timeouts, PID tracking, orphan recovery on
restart, and interrupted-job quarantine (`.sh.interrupted` + `rc=137`).

### Step 5 — The Vetro bridge

**Why Vetro's native agent fails on Tizen 5.5:**

1. `startAgent()` creates a `RootAgentServer` on a random TCP port
2. `prepareForRuntime()` calls `prepare()`, which calls
   `crypto.generateKeyPairSync` — does not exist in Node 4.4.3
3. `prepare()` throws `platformUnsupported`
4. The error handler sets `state.unsupported = true` and **closes the server**
5. `relaunch()` checks `state.unsupported` and returns immediately
6. Every call to `agentExecute()` rejects with `no-root-agent`

For reference, the intended flow on supported platforms:

1. `RootAgentServer` listens on 127.0.0.1 (random port)
2. Vetro stages `SamsungTvRootAgent.dll` + RSA keys + shared secret
3. SDB + `sdbd-tarlauncher` injects a tar archive that runs the .NET agent
4. The .NET agent connects back to the TCP port
5. Protocol: `SAMSUNG-TV-ROOT/1` with HMAC-SHA256 authentication
6. Agent proves `uid=0, euid=0, gid=0, egid=0` in the AUTH frame
7. Server sends EXEC commands (base64), agent returns RESULT with exit code

There is no built-in fallback for platforms without .NET.

**What the bridge does:**

The bridge patches `platform.js` to replace two functions — `agentExecute()`
and `status()` — with versions that fall back to the tiz0wn file-based agent
when the native TCP agent is unavailable:

```js
function agentExecute(cmd, timeoutMs) {
    // If the native TCP agent happens to be connected, use it
    if (agentServer && agentConnected)
        return agentServer.execute(cmd, timeoutMs || 30000);
    // Otherwise, submit through the tiz0wn file-based job queue
    return fileAgentExec(cmd, timeoutMs);
}
```

`fileAgentExec()` writes a `.sh` file to the tiz0wn `cmd/in/` directory, polls
`cmd/out/` for the `.done` marker at 250ms intervals, strips the `<<<TIZ0WN`
framing lines, and returns `{exit_code, timed_out, stdout, stderr}` — the
exact shape Vetro expects from its native agent.

The patched `status()` reports `agent.connected: true` when tiz0wn is running,
with `backend: "tiz0wn"` to distinguish it from the native TCP path.

**Two prerequisites for the bridge:**

1. **Output permissions**: the tiz0wn agent writes output files as `0600` by
   default. Vetro's service runs as uid 5001; the agent runs as root (uid 0)
   and chowns output to uid 901. Without world-readable permissions, Vetro
   cannot read the results. Apply once:

   ```sh
   sed -i 's/chmod 0600/chmod 0666/g' /opt/usr/share/tvroot/agent
   ```

2. **ES5 only**: the bridge code uses `var` declarations, no arrow functions,
   no template literals, no `const`/`let`. Node 4.4.3 rejects ES6+ syntax
   at parse time — a single `const` or `=>` would crash the entire Vetro
   service on startup.

---

## What survives what

| Event | Root (boot hook + agent) | Vetro bridge (platform.js) |
|---|---|---|
| TV reboot | survives | survives |
| TV standby / wake | survives | survives |
| Vetro update | survives | **lost** — Vetro overwrites platform.js |
| Factory reset | lost | lost |
| Firmware update | depends on A/B slot | lost |

After a Vetro update, re-apply the bridge with `repatch.sh`.

---

## Files

| File | Description |
|---|---|
| `vetro_fallback.js` | The bridge code spliced into platform.js (ES5, 58 lines) |
| `repatch.sh` | Re-applies the bridge after a Vetro update |
| `README.md` | This file |

---

## Usage

### First-time setup (after root is established)

```sh
TV=10.0.30.201   # adjust to your TV's IP

# 1. Patch the agent for world-readable output (once, persists on /opt)
curl -s -X POST "http://$TV:8099/exec" \
  -H 'Content-Type: application/json' \
  -d '{"cmd":"sed -i \"s/chmod 0600/chmod 0666/g\" /opt/usr/share/tvroot/agent"}'

# 2. Restart the agent to pick up the permission change
#    The new agent forks itself, waits, then kills the old one.
curl -s -X POST "http://$TV:8099/exec" \
  -H 'Content-Type: application/json' \
  -d '{"cmd":"cd /opt/usr/share/tvroot && nohup sh -c \"sleep 2; kill $(head -1 agent.pid | cut -d\\\" \\\" -f1); sleep 1; sh < agent\" >/dev/null 2>&1 &"}'
sleep 5

# 3. Serve vetro_fallback.js temporarily over HTTP
cd /path/to/this/repo
python3 -m http.server 9876 &

# 4. Download it on the TV
curl -s -X POST "http://$TV:8099/exec" \
  -H 'Content-Type: application/json' \
  -d "{\"cmd\":\"curl -s http://$(hostname -I | awk '{print $1}'):9876/vetro_fallback.js -o /tmp/vfb.js\"}"

# 5. Apply the bridge
./repatch.sh "$TV"

# 6. Stop the HTTP server
kill %1
```

### After a Vetro update

```sh
# Serve vetro_fallback.js over HTTP (step 3-4 above), then:
./repatch.sh <TV_IP>
```

The script finds the current `agentExecute`/`status` line numbers, backs up the
new platform.js, splices in the bridge, restarts Vetro, and verifies that
`agent.connected` is `true`.

If vetro_fallback.js is already served on a known URL, pass it as the second
argument to skip the temporary HTTP server:

```sh
./repatch.sh <TV_IP> http://<host>:9876/vetro_fallback.js
```

### Verifying

```sh
# Check root status
curl -s "http://$TV:8099/status" | python3 -c "
import sys, json; d = json.load(sys.stdin)
print('agent:', d.get('agent'))
print('commands:', d.get('rootCommands', {}).get('sinceStart'))
"
# Expected: agent: {'connected': True, 'backend': 'tiz0wn'}

# Execute a command as root through Vetro
curl -s -X POST "http://$TV:8099/exec" \
  -H 'Content-Type: application/json' \
  -d '{"cmd":"id && uname -a"}'
```

---

## Troubleshooting

### SDB cannot push files to the TV

SDB blocks pushes to most paths on Tizen 5.5. Use an HTTP transfer instead:

```sh
# On the host
python3 -m http.server 9876 &

# On the TV (through Vetro exec)
curl -s http://<host_ip>:9876/file.sh -o /tmp/file.sh
```

### UEP blocks script execution

```sh
sh /tmp/script.sh        # BLOCKED — UEP checks execve
sh -c "$(cat /tmp/script.sh)"   # OK — content invocation
sh < /tmp/script.sh             # OK — stdin redirection
```

### Agent output is empty / commands return no output

The agent is running with 0600 output permissions. Vetro (uid 5001) cannot
read files owned by root/uid 901:

```sh
# Fix: patch and restart
sed -i 's/chmod 0600/chmod 0666/g' /opt/usr/share/tvroot/agent
# Then restart the agent (see first-time setup step 2)
```

### Bridge lost after Vetro update

Vetro overwrites `platform.js` on update. The root hook and agent survive. Run
`repatch.sh` to splice the bridge back in.

### TV unresponsive after standby

The TV drops network during deep standby. SDB and HTTP become unreachable.
Wait for the TV to fully wake (network LED on), then:

```sh
# Kill stale SDB connection and reconnect
sdb kill-server
sdb connect <TV_IP>:26101
```

---

## Security notes

- `cmd/in/` is mode 0777. Any process that can write to this directory
  executes commands as root. This matches tiz0wn's original design.
- Output files at 0666 are world-readable. Job output may contain sensitive
  data (process lists, file contents, etc.).
- The rootfs patch (`dd` to p18) is irreversible without the backup stored in
  `/opt/usr/share/tvroot/carrier_backup.b64`. Verify it exists before making
  further changes to the TV.
- A firmware update may reflash the active partition or switch A/B slots. If
  the slot changes, the boot hook is on the inactive partition and root is
  lost — but the TV is not bricked (the other slot has a clean rootfs).
- The Remote PC / CIFS injection vector does not require prior access to the
  TV. Any device on the same network can trigger it. Keep the TV on an
  isolated VLAN or behind a firewall if this is a concern.

---

## License

MIT
