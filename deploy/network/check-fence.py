#!/usr/bin/env python3
"""Pre-exec read-only gate for the independent cgroup address fence. Never opens a network connection."""
import ipaddress as ip, json, os, pathlib, re, stat, subprocess, sys
P=pathlib.Path
U='jarvis-browser-egress.service'
def bpftool_path(lstat=os.lstat,readlink=os.readlink):
    # Only the controlled 'current' pointer may be a symlink. Execute the immutable
    # release path, not 'current', so changing the pointer cannot switch the binary.
    project=pathlib.PurePosixPath('/opt/jarvis-browser')
    distro='/usr/sbin/bpftool'
    def trusted_dir(p):
        s=lstat(p)
        if not stat.S_ISDIR(s.st_mode) or s.st_uid!=0 or s.st_mode&0o022:
            raise RuntimeError('unsafe bpftool directory')
    try:
        for p in (*reversed(project.parents),project):trusted_dir(p)
        pointer=lstat(project/'current')
    except FileNotFoundError:return distro
    if not stat.S_ISLNK(pointer.st_mode) or pointer.st_uid!=0:
        raise RuntimeError('unsafe current release pointer')
    target=project/pathlib.PurePosixPath(readlink(project/'current'))
    if target.parent!=project/'releases' or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}',target.name):
        raise RuntimeError('bpftool target is outside a single named release')
    for p in (project/'releases',target,target/'runtime',target/'runtime/bin'):trusted_dir(p)
    binary=target/'runtime/bin/bpftool'
    try:entry=lstat(binary)
    except FileNotFoundError:return distro
    mode=entry.st_mode
    if not stat.S_ISREG(mode) or entry.st_uid!=0 or mode&0o6022 or not mode&stat.S_IXUSR:
        raise RuntimeError('unsafe release bpftool')
    return str(binary)
def call(*cmd):return subprocess.check_output(cmd,text=True,stderr=subprocess.DEVNULL,timeout=3).strip()
def nets(unit,key):return {ip.ip_network(x,strict=False) for x in call('systemctl','show','-p',key,'--value','--',unit).split()}
def check():
    os.environ['PATH']='/usr/sbin:/usr/bin:/sbin:/bin'
    if call('systemctl','show',U,'-p','ControlGroup','--value')!='/system.slice/'+U:raise RuntimeError('unexpected cgroup')
    expected={ip.ip_network(x) for x in ('::/3','4000::/2','8000::/1')}
    reference=P('/run/jarvis-browser-network/host.nft').read_text()
    for family in ('deny4','deny6'):
        body=re.search(r'set '+family+r'\s*\{.*?elements\s*=\s*\{([^}]+)',reference,re.S)
        if not body:raise RuntimeError('missing deny set')
        expected.update(ip.ip_network(x.strip(),strict=False) for x in body[1].split(','))
    for iface in json.loads(call('ip','-j','addr','show')):
        expected.update(ip.ip_network(x['local'],strict=False) for x in iface.get('addr_info',[]))
    allow=nets(U,'IPAddressAllow');allowed_peer=ip.ip_network('198.18.235.2/32')
    if allow!={allowed_peer}:raise RuntimeError('missing exclusive peer exception')
    for parent in ('system.slice','-.slice'):
        if nets(parent,'IPAddressAllow')-{allowed_peer}:raise RuntimeError('unexpected ancestor allow exceptions')
    denied=nets(U,'IPAddressDeny')
    if not all(any(a.version==b.version and a.subnet_of(b) for b in denied) for a in expected):
        raise RuntimeError('unit address fence does not cover kernel/application inventory')
    # Direct attachments only. Do not infer support from systemd accepting the config string.
    progs=json.loads(call(bpftool_path(),'-j','cgroup','show','/sys/fs/cgroup/system.slice/'+U))
    names={x.get('name') for x in progs if isinstance(x.get('id'),int) and x['id']>0}
    if not {'sd_fw_egress','sd_fw_ingress'}<=names:raise RuntimeError('required systemd cgroup filters absent')
if __name__=='__main__':
    try:check()
    except Exception as e:print('Jarvis Browser egress cgroup fence unavailable:',type(e).__name__,file=sys.stderr);sys.exit(1)
