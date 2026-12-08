// tiz0wn-httpd: root command bridge over HTTP for Tizen 5.5
// ES5 — Node 4.4.3 compatible. No dependencies.
// Start: node < /opt/usr/share/tvroot/httpd.js &
//
// Endpoints:
//   POST /exec   {"cmd":"...", "timeout":30000}  → {"ok":true, "exit_code":0, "output":"..."}
//   GET  /status  → {"agent":true, "pid":"...", "uptime":...}
//   GET  /health  → {"ok":true}

var http = require('http');
var fs = require('fs');
var os = require('os');

var PORT = 9090;
var ROOT = '/opt/usr/share/tvroot';
var CMD_IN = ROOT + '/cmd/in';
var CMD_OUT = ROOT + '/cmd/out';
var MAX_BODY = 64 * 1024;

function agentReady() {
    try {
        fs.accessSync(ROOT + '/enable');
        fs.accessSync(ROOT + '/agent.pid');
        return true;
    } catch (e) {
        return false;
    }
}

function stripFrame(raw) {
    var lines = raw.split('\n');
    var buf = [];
    var rc = 0;
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf('<<<TIZ0WN') === 0) {
            var m = lines[i].match(/end rc=(\d+)/);
            if (m) rc = parseInt(m[1], 10);
            continue;
        }
        buf.push(lines[i]);
    }
    var out = buf.join('\n');
    if (out.length > 0 && out.charAt(out.length - 1) === '\n') out = out.slice(0, -1);
    return { output: out, rc: rc };
}

function execJob(cmd, timeoutMs, cb) {
    if (!agentReady()) {
        cb({ ok: false, error: 'agent not running' });
        return;
    }
    var name = 'h_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
    var t = timeoutMs || 30000;

    try {
        fs.writeFileSync(CMD_IN + '/' + name + '.sh.tmp', cmd + '\n');
        fs.renameSync(CMD_IN + '/' + name + '.sh.tmp', CMD_IN + '/' + name + '.sh');
    } catch (e) {
        cb({ ok: false, error: 'job submit: ' + e.message });
        return;
    }

    var start = Date.now();
    function poll() {
        if (Date.now() - start > t) {
            cb({ ok: true, exit_code: -1, output: '', timed_out: true });
            return;
        }
        try {
            fs.accessSync(CMD_OUT + '/' + name + '.done');
        } catch (e) {
            setTimeout(poll, 200);
            return;
        }
        var raw = '';
        try { raw = fs.readFileSync(CMD_OUT + '/' + name + '.txt', 'utf8'); } catch (e) {}
        try { fs.unlinkSync(CMD_OUT + '/' + name + '.done'); } catch (e) {}
        try { fs.unlinkSync(CMD_OUT + '/' + name + '.txt'); } catch (e) {}

        var parsed = stripFrame(raw);
        cb({ ok: true, exit_code: parsed.rc, output: parsed.output, timed_out: false });
    }
    setTimeout(poll, 200);
}

function readBody(req, maxBytes, cb) {
    var chunks = [];
    var size = 0;
    req.on('data', function (chunk) {
        size += chunk.length;
        if (size <= maxBytes) chunks.push(chunk);
    });
    req.on('end', function () {
        if (size > maxBytes) { cb(null); return; }
        cb(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', function () { cb(null); });
}

function json(res, code, obj) {
    var body = JSON.stringify(obj);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(body);
}

var server = http.createServer(function (req, res) {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end();
        return;
    }

    if (req.method === 'GET' && req.url === '/status') {
        var pid = '';
        try {
            pid = fs.readFileSync(ROOT + '/agent.pid', 'utf8').trim().split('\n')[0].split(' ')[0];
        } catch (e) {}
        json(res, 200, {
            agent: agentReady(),
            pid: pid,
            uptime: os.uptime(),
            hostname: os.hostname(),
            port: PORT
        });
        return;
    }

    if (req.method === 'GET' && req.url === '/health') {
        json(res, agentReady() ? 200 : 503, { ok: agentReady() });
        return;
    }

    if (req.method === 'POST' && req.url === '/exec') {
        readBody(req, MAX_BODY, function (body) {
            if (!body) { json(res, 400, { ok: false, error: 'bad request' }); return; }
            var parsed;
            try { parsed = JSON.parse(body); } catch (e) {
                json(res, 400, { ok: false, error: 'invalid json' });
                return;
            }
            if (!parsed.cmd || typeof parsed.cmd !== 'string') {
                json(res, 400, { ok: false, error: 'missing cmd' });
                return;
            }
            var timeout = 30000;
            if (typeof parsed.timeout === 'number') {
                timeout = Math.max(1000, Math.min(parsed.timeout, 120000));
            }
            execJob(parsed.cmd, timeout, function (result) {
                json(res, 200, result);
            });
        });
        return;
    }

    json(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, '0.0.0.0', function () {
    try { fs.writeFileSync(ROOT + '/httpd.pid', process.pid + '\n'); } catch (e) {}
});
