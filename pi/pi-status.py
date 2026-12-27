#!/usr/bin/env python3
"""Collects the state of this Pi for the status page (http://pi-status.local) and writes it to /run/pi-status/status.json.
Runs on the Pi itself as a service. It only reads, and the web page only ever sees this file: it gets no access to Docker."""
import glob, json, os, re, shutil, subprocess, sys, time

OUT = os.environ.get('PI_STATUS_FILE', '/run/pi-status/status.json')
VOID = os.environ.get('VOID_DIR', '')
EVERY = 10


def run(*cmd, timeout=20):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.stdout.strip() if r.returncode == 0 else ''
    except (OSError, subprocess.SubprocessError):
        return ''


def read(path):
    try:
        with open(path, errors='replace') as f:
            return f.read().replace('\0', '').strip()
    except OSError:
        return ''


last_cpu = None
def cpu_percent():
    global last_cpu
    n = [int(x) for x in read('/proc/stat').split('\n')[0].split()[1:9]]
    now = (sum(n), n[3] + n[4])
    old, last_cpu = last_cpu, now
    if not old or now[0] == old[0]:
        return None
    return round(100 * (1 - (now[1] - old[1]) / (now[0] - old[0])))


def system():
    mem = {k: int(v.split()[0]) * 1024 for k, v in (l.split(':') for l in read('/proc/meminfo').split('\n') if ':' in l)}
    disk = shutil.disk_usage('/')
    temp = read('/sys/class/thermal/thermal_zone0/temp')
    ip = re.search(r'src (\S+)', run('ip', '-4', 'route', 'get', '1.1.1.1'))
    os_name = re.search(r'PRETTY_NAME="?([^"\n]+)', read('/etc/os-release'))
    return {
        'name': os.uname().nodename, 'model': read('/proc/device-tree/model') or os.uname().machine, 'os': os_name and os_name.group(1),
        'ip': ip and ip.group(1), 'uptime': float(read('/proc/uptime').split()[0]), 'cpu': cpu_percent(), 'cores': os.cpu_count(),
        'temp': round(int(temp) / 1000) if temp.lstrip('-').isdigit() else None,
        'memory': {'used': mem['MemTotal'] - mem['MemAvailable'], 'total': mem['MemTotal']}, 'disk': {'used': disk.total - disk.free, 'total': disk.total},
        'rebootNeeded': os.path.exists('/var/run/reboot-required'),
    }


def containers():
    ids = run('docker', 'ps', '-aq').split()
    if not ids:
        return []
    try:
        details = json.loads(run('docker', 'inspect', *ids) or '[]')
    except ValueError:
        details = []
    stats = {}
    for line in run('docker', 'stats', '--no-stream', '--format', '{{json .}}').split('\n'):
        if line:
            s = json.loads(line)
            stats[s['Name']] = {'cpu': s['CPUPerc'], 'memory': s['MemUsage'].split(' / ')[0]}
    out = []
    for c in details:
        st, labels, name = c['State'], c['Config'].get('Labels') or {}, c['Name'].lstrip('/')
        ports = sorted({(int(b['HostPort']), b['HostIp'] in ('127.0.0.1', '::1')) for p in (c['NetworkSettings'].get('Ports') or {}).values() for b in p or [] if b.get('HostPort')})
        out.append({
            'name': name, 'project': labels.get('com.docker.compose.project'), 'service': labels.get('com.docker.compose.service') or name, 'image': c['Config']['Image'],
            'state': st['Status'], 'health': (st.get('Health') or {}).get('Status'), 'exitCode': st.get('ExitCode'), 'started': st.get('StartedAt'), 'finished': st.get('FinishedAt'),
            'restarts': c.get('RestartCount', 0), 'autostart': c['HostConfig']['RestartPolicy']['Name'] not in ('', 'no'),
            'ports': [{'port': p, 'local': l} for p, l in ports], **stats.get(name, {}),
        })
    return sorted(out, key=lambda c: (c['project'] or 'zz', c['service']))


SQL = """select json_build_object('version', split_part(current_setting('server_version'), ' ', 1), 'started', pg_postmaster_start_time(),
 'connections', (select count(*) from pg_stat_activity where datname is not null),
 'databases', (select json_agg(json_build_object('name', datname, 'size', pg_database_size(datname)) order by datname) from pg_database where not datistemplate and datname <> 'postgres'))"""
def databases(all_containers):
    out = []
    for c in all_containers:
        kind = re.search(r'(postgres|postgis|timescale|mariadb|mysql|redis|valkey|mongo|influx)', c['image'].lower())
        if not kind:
            continue
        kind = {'postgis': 'postgres', 'timescale': 'postgres'}.get(kind.group(1), kind.group(1))
        # helpers such as backup jobs use a database image without being a database
        if kind == 'postgres' and c['state'] == 'running' and not run('docker', 'exec', c['name'], 'sh', '-c', 'cat /proc/1/comm /proc/[0-9]*/comm 2>/dev/null | grep -m1 postgres'):
            continue
        db = {'container': c['name'], 'project': c['project'], 'kind': kind, 'running': c['state'] == 'running', 'answers': None}
        if db['running'] and kind == 'postgres':
            r = run('docker', 'exec', c['name'], 'sh', '-c', 'psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" -Atc "$0"', SQL)
            db['answers'] = bool(r)
            if r:
                db.update(json.loads(r))
        out.append(db)
    return out


def backups():
    files = [f for f in glob.glob(os.path.join(VOID, 'backups', 'void-*.dump'))] if VOID else []
    if not files:
        return None
    newest = max(files, key=os.path.getmtime)
    return {'file': os.path.basename(newest), 'time': os.path.getmtime(newest), 'size': os.path.getsize(newest), 'count': len(files)}


def port80(all_containers):
    for c in all_containers:
        if c['state'] == 'running' and any(p['port'] == 80 for p in c['ports']):
            return 'Docker container ' + c['name']
    m = re.search(r'users:\(\("([^"]+)"', run('ss', '-Hltnp', 'sport = :80'))
    return m and m.group(1)


def collect():
    c = containers()
    return {'time': time.time(), 'system': system(), 'docker': bool(run('docker', 'version', '--format', '{{.Server.Version}}')),
            'containers': c, 'databases': databases(c), 'backup': backups(), 'port80': port80(c)}


def main():
    cpu_percent()
    while True:
        try:
            tmp = OUT + '.tmp'
            with open(tmp, 'w') as f:
                json.dump(collect(), f)
            os.chmod(tmp, 0o644)
            os.replace(tmp, OUT)
        except Exception as e:  # keep going: the page shows how old the last state is
            print('collecting failed:', repr(e), file=sys.stderr, flush=True)
        if '--once' in sys.argv:
            break
        time.sleep(EVERY)


main()
