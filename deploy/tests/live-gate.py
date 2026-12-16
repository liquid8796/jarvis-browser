#!/usr/bin/env python3
"""Read-only staging assertions. No HTTP, DNS, packet generation or credential/content logging."""
import hashlib, ipaddress, json, os, pathlib, socket, stat, subprocess, sys
P=pathlib.Path
NS="jb-browser"
D=P("/run/jarvis-browser-network")
CHROME=P('browsers/chromium-1255/chrome-linux-arm64/chrome')
CHROMIUM_CHILD_CAPS=1<<21  # CAP_SYS_ADMIN, valid only in the verified child user namespace
FORBIDDEN_SWITCHES=('--no-sandbox','--disable-setuid-sandbox','--disable-namespace-sandbox',
                    '--disable-seccomp-filter-sandbox','--single-process','--remote-debugging-port')
def check(ok, description):
    if not ok: raise RuntimeError(description)
def run(*args): return subprocess.check_output(args,text=True,stderr=subprocess.DEVNULL).strip()
def unit(s,prop): return run("systemctl","show","jarvis-browser-"+s+".service","--property="+prop,"--value")
def group(s):
    root=P("/sys/fs/cgroup"+unit(s,"ControlGroup"))
    check(root.is_dir() and root!=P('/sys/fs/cgroup'),"missing scoped cgroup")
    return {int(p) for file in root.rglob('cgroup.procs') for p in file.read_text().split()}
def code(pid): return (P('/proc')/str(pid)/'cmdline').read_bytes().decode(errors='replace').split('\x00')
def ns_id(path):
    a=os.stat(path);return (a.st_dev,a.st_ino)
def process_argv(raw_args,executable,pinned):
    chrome=pinned is not None and executable==pinned
    nonempty=[a for a in raw_args if a] if chrome else []
    if len(nonempty)==1:
        # Chromium on this build rewrites its child process title into one argv entry.
        # Only tokenize when the kernel executable identity matches the pinned release.
        split=nonempty[0].split()
        if len(split)>1:return split,True
    return raw_args,chrome
def has_forbidden_flags(args):
    return any(x.startswith(FORBIDDEN_SWITCHES) for x in args)
def valid_process_capabilities(role,uid,cap_eff,process_uid,no_new_privs,*,host_ns=None,main_worker_ns=None,
                               process_ns=None,uid_map='',executable=None,pinned=None):
    if uid<=0 or tuple(process_uid)!=(uid,)*4 or no_new_privs is not True:return False
    if cap_eff==0:return True
    return (role=='worker' and cap_eff==CHROMIUM_CHILD_CAPS and
            host_ns is not None and main_worker_ns is not None and process_ns is not None and
            process_ns not in (host_ns,main_worker_ns) and uid_map.split()==[str(uid),str(uid),'1'] and
            pinned is not None and executable==pinned)
def pinned_chromium():
    project=P('/opt/jarvis-browser')
    for d in (*reversed(project.parents),project,project/'releases'):
        m=d.lstat()
        check(stat.S_ISDIR(m.st_mode) and m.st_uid==0 and not m.st_mode&0o022,'unsafe Chromium release directory')
    pointer=(project/'current').lstat()
    check(stat.S_ISLNK(pointer.st_mode) and pointer.st_uid==0,'unsafe Chromium release pointer')
    root=project/P(os.readlink(project/'current'))
    check(root.parent==project/'releases' and root.name not in ('','.','..'),'Chromium is not part of a pinned release')
    binary=root/CHROME
    for d in [root,*(root/x for x in reversed(CHROME.parents) if x!=P('.'))]:
        m=d.lstat()
        check(stat.S_ISDIR(m.st_mode) and m.st_uid==0 and not m.st_mode&0o022,'unsafe Chromium release directory')
    m=binary.lstat()
    check(stat.S_ISREG(m.st_mode) and m.st_uid==0 and not m.st_mode&0o6022 and bool(m.st_mode&stat.S_IXUSR),'unsafe pinned Chromium binary')
    return (m.st_dev,m.st_ino)
def process_status(path):
    return dict(l.split(':',1) for l in path.read_text().splitlines() if ':' in l)
def proc_start(path):
    # proc stat field 22, ignoring a process comm which itself can contain spaces/parentheses.
    return (path/'stat').read_text().rpartition(')')[2].split()[19]
def sha(command): return hashlib.sha256(subprocess.check_output(command)).hexdigest()
def listen(pid, uid=None):
    result=set()
    for table in ("tcp","tcp6","udp","udp6"):
        f=P(f"/proc/{pid}/net/{table}")
        if not f.exists(): continue
        for line in f.read_text().splitlines()[1:]:
            s=line.split()
            # UDP 07 = unconnected; allow short-lived connected resolver sockets, never a server port.
            if (uid is None or int(s[7])==uid) and s[3]==("0A" if table.startswith("tcp") else "07"):
                h,p=s[1].split(':');raw=bytes.fromhex(h)
                addr=ipaddress.ip_address(b''.join(raw[i:i+4][::-1] for i in range(0,len(raw),4)))
                result.add((table,str(addr),int(p,16)))
    return result
def go():
    import pwd
    check(os.geteuid()==0,"needs root for read-only proc/nft introspection")
    ids={s:pwd.getpwnam('jb-'+s).pw_uid for s in ('gateway','worker','egress')}
    check(len(set(ids.values()))==3 and 0 not in ids.values(),"non-exclusive service IDs")
    for name in (*ids,"network","policy-watch"):
        check(unit(name,'ActiveState')=='active',"inactive "+name)
    for scope,cmd in [('host',['nft','-sn','list','table','inet','jb_host']),('worker',['ip','netns','exec',NS,'nft','-sn','list','table','inet','jb_worker'])]:
        check(sha(cmd)==(D/(scope+'.sha')).read_text().strip(),scope+" rules drift")
    check(not json.loads(run('ip','-n',NS,'-4','-j','route','show','default')),"worker has IPv4 default route")
    check(not json.loads(run('ip','-n',NS,'-6','-j','route','show','default')),"worker has IPv6 default route")
    interfaces=json.loads(run('ip','-n',NS,'-j','link','show'))
    check({x['ifname'] for x in interfaces}=={'lo','jb-w0'},"unexpected worker interface")
    check(all('UP' not in x['flags'] for x in interfaces if x['ifname']=='lo'),"worker loopback up")
    check(run('ip','netns','exec',NS,'sysctl','-n','net.ipv6.conf.all.disable_ipv6')=='1',"worker IPv6 active")
    main={k:int(unit(k,"MainPID")) for k in ids}
    check(ns_id(f'/proc/{main["worker"]}/ns/net')==ns_id('/run/netns/'+NS)!=ns_id('/proc/1/ns/net'),"worker network not isolated")
    check(ns_id(f'/proc/{main["worker"]}/root')==ns_id('/opt/jarvis-browser/jail'),"worker rootfs mismatch")
    check(ns_id(f'/proc/{main["worker"]}/ns/mnt')!=ns_id('/proc/1/ns/mnt'),"worker mount not isolated")
    check(ns_id(f'/proc/{main["worker"]}/ns/ipc')!=ns_id('/proc/1/ns/ipc'),"worker X11 shared-memory IPC not isolated")
    sock=P('/run/jarvis-browser-worker/worker.sock'); s=sock.stat()
    import grp
    check(stat.S_ISSOCK(s.st_mode) and stat.S_IMODE(s.st_mode)==0o660 and s.st_uid==ids['worker'] and s.st_gid==grp.getgrnam('jb-ipc').gr_gid,"unsafe worker socket")
    check(stat.S_IMODE(sock.parent.stat().st_mode)==0o750,"socket directory mode")
    profiles=P('/var/lib/jarvis-browser-worker/profiles')
    for d in (profiles,*profiles.iterdir()):
        st=d.lstat()
        check(st.st_uid==ids['worker'] and stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode)==0o700,"unsafe profile directory")
    check(listen(main['gateway'],ids['gateway'])=={('tcp','127.0.0.1',18479)},"unexpected gateway socket")
    check(listen(main['egress'],ids['egress'])=={('tcp','198.18.235.1',18080)},"unexpected egress socket (run at rest)")
    check(not listen(main['worker']),"IP listener inside worker namespace")
    seen_x=seen_renderer=seen_browser=False
    render_filters=[];browser_filters=[]
    profile=P('/etc/jarvis-browser/chromium.apparmor-label')
    st=profile.lstat();check(stat.S_ISREG(st.st_mode) and st.st_uid==0 and not st.st_mode & 0o022,'unsafe pinned AppArmor configuration')
    label=profile.read_text().strip();check(label and label!='unconfined' and 'complain' not in label,'unpinned AppArmor profile')
    svc_status=dict(l.split(':',1) for l in P(f'/proc/{main["worker"]}/status').read_text().splitlines() if ':' in l)
    service_filters=int(svc_status['Seccomp_filters'])
    host_userns=ns_id('/proc/1/ns/user')
    worker_userns=ns_id(f'/proc/{main["worker"]}/ns/user')
    pinned=pinned_chromium()
    for role,uid in ids.items():
        for pid in group(role):
            p=P('/proc')/str(pid)
            try:
                start=proc_start(p) if role=='worker' else None
                observed=ns_id(p/'exe') if role=='worker' else None
                args,chrome=process_argv(code(pid),observed,pinned)
                status=process_status(p/'status')
                if chrome:check(start==proc_start(p) and observed==ns_id(p/'exe'),
                                'Chromium executable changed during read; retry gate at rest')
            except FileNotFoundError: raise RuntimeError("process changed during read; retry gate at rest") from None
            # Keep the default at zero. Chrome's sandbox helper can have CAP_SYS_ADMIN only
            # in its own single-UID user namespace; this must not describe any host privilege.
            cap_eff=int(status['CapEff'],16)
            process_uid=tuple(map(int,status['Uid'].split()))
            nnp=status['NoNewPrivs'].strip()=='1'
            info={}
            if role=='worker' and cap_eff==CHROMIUM_CHILD_CAPS and process_uid==(uid,)*4 and nnp:
                userns=ns_id(p/'ns/user')
                info=dict(host_ns=host_userns,main_worker_ns=worker_userns,process_ns=userns,
                          uid_map=(p/'uid_map').read_text(),executable=observed,pinned=pinned)
                current=process_status(p/'status')
                check(start==proc_start(p) and userns==ns_id(p/'ns/user') and observed==ns_id(p/'exe') and
                      all(current.get(k)==status.get(k) for k in ('Uid','CapEff','NoNewPrivs')),
                      'Chromium helper changed during read; retry gate at rest')
            check(valid_process_capabilities(role,uid,cap_eff,process_uid,nnp,**info),
                  "privileged project process or unverified Chromium helper")
            check(not has_forbidden_flags(args),"forbidden Chromium flag")
            if role!='worker':continue
            if args and P(args[0]).name=='Xvfb':
                seen_x=True;check('-nolisten' in args and args[args.index('-nolisten')+1]=='tcp' and '-auth' in args and '-ac' not in args,"unsafe X display")
            if chrome and '--type=renderer' in args:
                seen_renderer=True
                render_filters.append(int(status['Seccomp_filters']))
                check(status['Seccomp'].strip()=='2' and ns_id(p/'ns/pid')!=ns_id(f'/proc/{main["worker"]}/ns/pid'),"renderer lacks PID namespace/seccomp")
            if chrome and '--remote-debugging-pipe' in args and not any(x.startswith('--type=') for x in args):
                seen_browser=True;browser_filters.append(int(status['Seccomp_filters']))
                check((p/'attr/current').read_text().strip()==label,'browser AppArmor label mismatch')
    check(seen_x and seen_renderer and seen_browser,"create a benign owned page/session; live renderer, pipe and private Xvfb required")
    check(min(render_filters)>max([service_filters,*browser_filters]),'renderer must install a seccomp filter beyond service/browser baseline')
    check((D/'ready').is_file(),'network protection revoked')
    subprocess.run([sys.executable,'-IB',str(P(__file__).resolve().parents[1]/'network'/'check-fence.py')],check=True)
    print("PASS read-only staging process, sockets, isolation and policy snapshot; NOT permission to publish")
if __name__=='__main__':
    try:go()
    except Exception as e:
        print("BLOCKED:",type(e).__name__,str(e),file=sys.stderr);sys.exit(1)
