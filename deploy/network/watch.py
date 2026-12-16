#!/usr/bin/env python3
"""Observe both nft namespaces. No network probes; revoke only fixed service cgroups."""
import hashlib, json, os, pathlib, re, selectors, socket, subprocess, sys
P=pathlib.Path
D=P('/run/jarvis-browser-network')
CG=P('/sys/fs/cgroup/system.slice')
NS='jb-browser'
def matches(expected, observed):
    return isinstance(expected,str) and re.fullmatch('[0-9a-f]{64}',expected) is not None and expected==observed
def checked(inspect,revoke):
    try:inspect()
    except BaseException:
        revoke()
        raise
def revoke():
    try:(D/'ready').unlink(missing_ok=True)
    except OSError:pass
    for name in ('egress','worker','gateway'):
        target=CG/f'jarvis-browser-{name}.service'/'cgroup.kill'
        try:target.write_text('1')
        except FileNotFoundError:pass
        except OSError:pass  # Dependency also stops the units on watchdog/monitor failure.
def command(scope):
    return ([] if scope=='host' else ['ip','netns','exec',NS])+['nft']
def link_index(blob):
    interfaces=json.loads(blob)
    if not isinstance(interfaces,list) or len(interfaces)!=1 or not isinstance(interfaces[0],dict):
        raise RuntimeError('missing or ambiguous interface')
    i=interfaces[0].get('ifindex')
    if interfaces[0].get('ifname')!='jb-h0' or type(i) is not int or i<1:
        raise RuntimeError('invalid interface identity')
    return i
def check_kernel():
    st=os.stat('/run/netns/'+NS)
    link=link_index(subprocess.check_output(['ip','-j','link','show','dev','jb-h0'],stderr=subprocess.DEVNULL,timeout=.8))
    if f'{st.st_dev}:{st.st_ino}'!=(D/'ns.id').read_text().strip() or (D/'link.id').read_text().strip()!=str(link):
        raise RuntimeError('namespace/link identity changed')
    for scope,table in [('host','jb_host'),('worker','jb_worker')]:
        result=subprocess.check_output(command(scope)+['-sn','list','table','inet',table],stderr=subprocess.DEVNULL,timeout=.8)
        if not matches((D/(scope+'.sha')).read_text().strip(), hashlib.sha256(result).hexdigest()):raise RuntimeError('policy drift')
def notify(value):
    target=os.environ['NOTIFY_SOCKET']
    with socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM) as s:s.sendto(value,('\0'+target[1:]) if target.startswith('@') else target)
def run():
    os.environ['PATH']='/usr/sbin:/usr/bin:/sbin:/bin'
    procs=[]
    try:
        with selectors.DefaultSelector() as poll:
            for scope in ('host','worker'):
                p=subprocess.Popen(['stdbuf','-oL']+command(scope)+['monitor','ruleset'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
                procs.append(p);poll.register(p.stdout,selectors.EVENT_READ)
            def inspect():
                if any(p.poll() is not None for p in procs):raise RuntimeError('nft monitor unavailable')
                check_kernel()
            checked(inspect,revoke)
            notify(b'READY=1')
            while True:
                events=poll.select(.5)
                for key,_ in events:
                    if not os.read(key.fd,65536):raise RuntimeError('nft event stream closed')
                checked(inspect,revoke);notify(b'WATCHDOG=1')
    except BaseException:
        revoke(); raise
    finally:
        for p in procs:
            if p.poll() is None:p.terminate()
if __name__=='__main__':
    try:run()
    except Exception:
        print('Jarvis Browser: policy observer unavailable or drifted; services blocked',file=sys.stderr);sys.exit(1)
