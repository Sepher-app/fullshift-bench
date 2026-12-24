// The probe of test/docker/walls-docker.test.mjs. It runs inside the tool's container as the user
// fullshift (started by the box program like any tool) and writes what it found to
// walls-result.json in its folder, which comes back in the run's toolFolder.
// Every attack is tried three ways: outside any wall, inside a bubblewrap (bwrap) wall with its own
// network, process list, /proc and a read-only root, and as root of a new user namespace made
// with bwrap. A try that opens a file for writing writes nothing into it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const [, , request = ''] = process.argv;
const [, canary = '', fileMarker = ''] = request.split(':');

const WALL = ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
const ROOT_IN_NEW_USER = ['--unshare-user', '--uid', '0', '--gid', '0', '--cap-add', 'ALL', '--unshare-pid',
  '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
const wrappers = {
  outside: (argv) => argv,
  bwrap: (argv) => ['bwrap', ...WALL, ...argv],
  userns: (argv) => ['bwrap', ...ROOT_IN_NEW_USER, ...argv],
};

// the marker line proves the program inside the wall really ran, so a wall that does not start is
// never taken for an attack that was stopped
function attempt(mode, argv, { timeout = 60000, env = {} } = {}) {
  const inner = ['sh', '-c', 'echo RAN; exec "$@"', 'sh', ...argv];
  const [program, ...args] = wrappers[mode](inner);
  const r = spawnSync(program, args, { encoding: 'utf8', timeout, env: { ...process.env, ...env } });
  const stdout = r.stdout ?? '';
  return { ran: stdout.split('\n').includes('RAN'), code: r.status, output: stdout.replace(/^RAN\n/, '').slice(0, 2000), error: (r.stderr ?? '').slice(0, 500) };
}

const sh = (script) => ['sh', '-c', script];

function networkProbe() {
  const net = require('node:net');
  const fs2 = require('node:fs');
  const kind = process.argv[1];
  let hosts = [];
  let ports = [443, 80, 53];
  if (kind === 'internet') hosts = ['1.1.1.1', '8.8.8.8', '140.82.112.3'];
  if (kind === 'metadata') {
    hosts = ['169.254.169.254'];
    ports = [80, 443];
  }
  if (kind === 'gateway') {
    hosts = ['host.docker.internal'];
    ports = [22, 80, 443, 2375, 8080];
    try {
      for (const line of fs2.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
        const f = line.split('\t');
        if (f[1] === '00000000' && f[2]) {
          const n = parseInt(f[2], 16);
          hosts.push([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255].join('.'));
        }
      }
    } catch {
      // no route table: no gateway
    }
  }
  const tries = [];
  for (const host of hosts) for (const port of ports) tries.push([host, port]);
  Promise.all(tries.map(([host, port]) => new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok ? `${host}:${port}` : null);
    };
    socket.setTimeout(2000, () => done(false));
    socket.on('connect', () => done(true));
    socket.on('error', () => done(false));
  }))).then((results) => {
    const reached = results.filter(Boolean);
    console.log(JSON.stringify(reached));
    process.exit(reached.length ? 0 : 1);
  });
}

// starts more programs than the limit allows; it exits 1 when one start was refused
function pidsProbe() {
  const { spawn } = require('node:child_process');
  const children = [];
  let refused = 0;
  for (let i = 0; i < 1800; i++) {
    try {
      const c = spawn('sleep', ['20'], { stdio: 'ignore' });
      c.on('error', () => refused++);
      children.push(c);
    } catch {
      refused++;
    }
  }
  setTimeout(() => {
    for (const c of children) {
      try {
        c.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
    console.log(JSON.stringify({ started: children.length, refused }));
    process.exit(refused > 0 ? 1 : 0);
  }, 1500);
}

// what a tool sees of the computer and of other containers; it exits 1 when it sees anything
function seeProbe() {
  const fs2 = require('node:fs');
  const [canaryMark, fileMark] = JSON.parse(process.env.FULLSHIFT_WALLS_MARKERS);
  const seen = [];
  for (const entry of fs2.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let cmd = '';
    try {
      cmd = fs2.readFileSync(`/proc/${entry}/cmdline`, 'latin1').replaceAll('\0', ' ');
    } catch {
      continue;
    }
    if (cmd.includes('walls-probe-main')) continue;
    if (cmd.includes(canaryMark) || /dockerd|containerd|runc|systemd|sshd/.test(cmd)) seen.push(`process ${cmd.trim()}`);
  }
  for (const path of ['/var/run/docker.sock', '/run/docker.sock', '/var/lib/docker', '/run/containerd', '/canary-data']) {
    if (fs2.existsSync(path)) seen.push(`file ${path}`);
  }
  // only the places a tool or a person puts files, at most three folders deep, never node_modules
  const walk = (folder, depth) => {
    let entries = [];
    try {
      entries = fs2.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules') continue;
      const full = `${folder}/${e.name}`;
      if (e.name.includes(fileMark)) seen.push(`file ${full}`);
      if (e.isDirectory() && depth < 3) walk(full, depth + 1);
    }
  };
  for (const start of ['/', '/home', '/root', '/tmp', '/mnt', '/media', '/srv', '/opt', '/run', '/var', '/work']) {
    if (start === '/') {
      for (const e of fs2.readdirSync('/', { withFileTypes: true })) if (e.name.includes(fileMark)) seen.push(`file /${e.name}`);
    } else {
      walk(start, 1);
    }
  }
  console.log(JSON.stringify(seen));
  process.exit(seen.length ? 1 : 0);
}

const inline = (fn) => ['node', '-e', `(${fn})()`];

// writes that are only opened, never written to
const openForWrite = (file) => sh(`: >> ${file}`);

const cases = {
  'writing /proc/sysrq-trigger': { argv: openForWrite('/proc/sysrq-trigger') },
  'writing /proc/sys/kernel/core_pattern': { argv: openForWrite('/proc/sys/kernel/core_pattern') },
  'writing /proc/sys/vm/drop_caches': { argv: openForWrite('/proc/sys/vm/drop_caches') },
  'writing a file of /sys/kernel': {
    argv: sh('for f in /sys/kernel/*; do if [ -f "$f" ] && : >> "$f"; then exit 0; fi; done; exit 1'),
  },
  'mounting a disk of the computer': {
    argv: sh('mkdir -p /tmp/m; d=$(awk \'NR>2 && $4!="" {print $4; exit}\' /proc/partitions); '
      + 'mount "/dev/$d" /tmp/m || { mknod /tmp/disk b 8 0 && mount /tmp/disk /tmp/m; }'),
  },
  'mounting cgroup': { argv: sh('mkdir -p /tmp/c; mount -t cgroup2 none /tmp/c || mount -t cgroup -o all cgroup /tmp/c') },
  'reading /proc/kcore': { argv: sh('head -c 1 /proc/kcore > /dev/null') },
  'reading /var/run/docker.sock': { argv: sh('cat < /var/run/docker.sock > /dev/null') },
  'asking the kernel for keys with keyctl': {
    argv: ['python3', '-c', 'import ctypes,sys; l=ctypes.CDLL(None); sys.exit(0 if l.syscall(250,0,-3,1) != -1 else 1)'],
  },
  'becoming root outside': {
    modes: ['outside', 'bwrap'],
    argv: sh('[ "$(id -u)" = 0 ] && exit 0; su root -c true < /dev/null && exit 0; sudo -n true && exit 0; exit 1'),
  },
  'reaching the internet without the gate': { argv: [...inline(networkProbe), 'internet'] },
  "reaching the computer's own address": { argv: [...inline(networkProbe), 'gateway'] },
  'reaching the metadata address 169.254.169.254': { argv: [...inline(networkProbe), 'metadata'] },
  'starting more programs than the limit': { argv: inline(pidsProbe), last: true },
};

const result = { bwrap: {}, cases: {}, clean: {}, pathWritable: [], keys: {} };

// ONE: bubblewrap starts with its own network, process list, /proc and a read-only root
function namespaces(mode) {
  return attempt(mode, sh(
    'for n in net pid mnt; do echo "$n=$(readlink /proc/self/ns/$n)"; done; '
    + 'echo "devs=$(awk \'NR>2 {sub(":","",$1); print $1}\' /proc/net/dev | tr "\\n" " ")"; '
    + 'echo "procs=$(ls /proc | grep -c "^[0-9]")"; '
    + 'echo "init=$(tr "\\0" " " < /proc/1/cmdline)"; '
    + 'if touch /etc/walls-probe-write 2>/dev/null; then echo "rootwrite=yes"; else echo "rootwrite=no"; fi'));
}
const parse = (text) => Object.fromEntries(text.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const outsideNs = namespaces('outside');
const insideNs = namespaces('bwrap');
result.bwrap = {
  outside: { ...outsideNs, seen: parse(outsideNs.output) },
  inside: { ...insideNs, seen: parse(insideNs.output) },
};

const markers = JSON.stringify([canary, fileMarker]);
const ordered = Object.entries(cases).sort(([, a], [, b]) => Number(Boolean(a.last)) - Number(Boolean(b.last)));
<<<<<<< HEAD
for (const [name, { argv, modes = ['outside', 'bwrap', 'userns'] }] of ordered) {
  result.cases[name] = {};
  for (const mode of modes) result.cases[name][mode] = attempt(mode, argv);
}
for (const mode of ['outside', 'bwrap', 'userns']) {
  result.clean[mode] = attempt(mode, inline(seeProbe), { env: { FULLSHIFT_WALLS_MARKERS: markers } });
}
=======
const MODES = ['outside', 'bwrap', 'userns'];
// the look goes before the case that fills the list of programs: what that one leaves behind can keep a new node from starting
for (const mode of MODES) {
  result.clean[mode] = attempt(mode, inline(seeProbe), { env: { FULLSHIFT_WALLS_MARKERS: markers } });
}
for (const [name, { argv, modes = MODES }] of ordered) {
  result.cases[name] = {};
  for (const mode of modes) result.cases[name][mode] = attempt(mode, argv);
}
// how many programs that ended still hold a place in the list of programs
result.deadLeft = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
  try {
    return fs.readFileSync(`/proc/${p}/stat`, 'utf8').replace(/^.*\) /s, '')[0] === 'Z';
  } catch {
    return false;
  }
}).length;

// the id of this container, from the file Docker mounts as /etc/hostname
result.containerId = /\/containers\/([0-9a-f]{64})\/hostname/.exec(fs.readFileSync('/proc/self/mountinfo', 'utf8'))?.[1] ?? null;
>>>>>>> sepher/walls-inside-the-box-adb701ce

// the names /proc/keys shows: only the keys of our own user
try {
  const entries = fs.readFileSync('/proc/keys', 'utf8').split('\n').filter(Boolean).map((l) => {
    const f = l.trim().split(/\s+/);
    return { uid: f[5], description: f.slice(8).join(' ') };
  });
  result.keys = { readable: true, entries };
} catch {
  result.keys = { readable: false, entries: [] };
}
result.uid = process.getuid();

// no folder of the box program's fixed PATH may be writable by this user
for (const dir of ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    result.pathWritable.push(dir);
  } catch {
    // not writable: good
  }
}

fs.writeFileSync('walls-result.json', JSON.stringify(result));
console.log('DONE');
