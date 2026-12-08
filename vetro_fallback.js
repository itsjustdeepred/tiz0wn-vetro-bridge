// --- tiz0wn file-based root agent fallback (ES5, Node 4.4) ---
// Bridge between Vetro's agentExecute() and the tiz0wn shell-based job queue.
// Replaces agentExecute() and status() in platform.js when the native TCP
// agent cannot start (Tizen 5.5: no .NET, no crypto.generateKeyPairSync).
//
// Prerequisites:
//   - tiz0wn agent running as root with /opt/usr/share/tvroot/enable present
//   - Agent output files must be 0666 (not 0600) so Vetro uid 5001 can read them
//     Patch: sed -i 's/chmod 0600/chmod 0666/g' /opt/usr/share/tvroot/agent

var tiz0wnRoot = '/opt/usr/share/tvroot';
var tiz0wnIn = tiz0wnRoot + '/cmd/in';
var tiz0wnOut = tiz0wnRoot + '/cmd/out';
function tiz0wnReady() {
    try { fs.accessSync(tiz0wnRoot + '/enable'); fs.accessSync(tiz0wnRoot + '/agent.pid'); return true; }
    catch (e) { return false; }
}
function fileAgentExec(cmd, timeoutMs) {
    if (!tiz0wnReady()) { var e = new Error('tiz0wn not running'); e.code = 'no-root-agent'; return Promise.reject(e); }
    var n = 'v_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
    var t = timeoutMs || 30000;
    try { fs.writeFileSync(tiz0wnIn + '/' + n + '.sh.tmp', cmd + '\n'); fs.renameSync(tiz0wnIn + '/' + n + '.sh.tmp', tiz0wnIn + '/' + n + '.sh'); }
    catch (e) { var we = new Error('job submit: ' + e.message); we.code = 'no-root-agent'; return Promise.reject(we); }
    return new Promise(function (ok) {
        var s = Date.now();
        function poll() {
            if (Date.now() - s > t) { ok({exit_code: -1, timed_out: true, stdout: '', stderr: 'timeout'}); return; }
            try { fs.accessSync(tiz0wnOut + '/' + n + '.done'); } catch (e) { setTimeout(poll, 250); return; }
            var out = '', rc = 0;
            try {
                var raw = fs.readFileSync(tiz0wnOut + '/' + n + '.txt', 'utf8');
                var lines = raw.split('\n'), buf = [];
                for (var i = 0; i < lines.length; i++) {
                    if (lines[i].indexOf('<<<TIZ0WN') === 0) { var m = lines[i].match(/end rc=(\d+)/); if (m) rc = parseInt(m[1], 10); continue; }
                    buf.push(lines[i]);
                }
                out = buf.join('\n'); if (out.charAt(out.length - 1) === '\n') out = out.slice(0, -1);
            } catch (e) { out = ''; }
            try { fs.unlinkSync(tiz0wnOut + '/' + n + '.done'); } catch (e) {}
            try { fs.unlinkSync(tiz0wnOut + '/' + n + '.txt'); } catch (e) {}
            ok({exit_code: rc, timed_out: false, stdout: out, stderr: ''});
        }
        setTimeout(poll, 250);
    });
}
function agentExecute(cmd, timeoutMs) {
    if (agentServer && agentConnected) return agentServer.execute(cmd, timeoutMs || 30000);
    return fileAgentExec(cmd, timeoutMs);
}

function status() {
    var t0 = tiz0wnReady();
    return Object.assign({}, state, { mode: 'tv-integration', agentLog: agentServer ? agentServer.log : [],
        timing: {firstConnect: timing.firstConnect, reconnect: timing.reconnect, losses: timing.losses},
        channel: agentServer ? agentServer.channel : null,
        agent: {connected: agentConnected || t0, backend: agentConnected ? 'tcp' : (t0 ? 'tiz0wn' : 'none')} });
}
