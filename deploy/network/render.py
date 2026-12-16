#!/usr/bin/env python3
"""Validate root-managed JSON; emit only typed literals, never evaluate config."""
import ipaddress, json, pathlib, stat, sys
def render(cfg, uid):
    if not {"dns4","deny_ips"}<=set(cfg)<={"dns4","deny_ips","deny_cidrs"}: raise ValueError("expected dns4, deny_ips, optional deny_cidrs")
    if not isinstance(cfg["deny_ips"],list) or not isinstance(cfg.get("deny_cidrs",[]),list): raise ValueError("expected arrays")
    literals=[cfg["dns4"],*cfg["deny_ips"],*cfg.get("deny_cidrs",[])]
    if any(not isinstance(x,str) or "%" in x for x in literals): raise ValueError("unscoped IP literals required")
    dns = ipaddress.IPv4Address(cfg["dns4"])
    addresses = {ipaddress.ip_address(x) for x in cfg["deny_ips"]}
    networks = {ipaddress.ip_network(x,strict=True) for x in cfg.get("deny_cidrs",[])}
    if len(networks)>128:raise ValueError("at most 128 additional private routes")
    if (not dns.is_global or dns.is_multicast or dns in addresses or
        any(dns in n for n in networks if n.version==4) or
        ipaddress.ip_address("158.180.59.36") not in addresses or uid < 1):
        raise ValueError("invalid approved resolver, deployment public-IP aliases or proxy UID")
    extra = {}
    for family, default in [(4,"192.0.2.1"),(6,"2001:db8::1")]:
        extra[family] = sorted(str(ip) for ip in (*addresses,*networks) if ip.version == family) or [default]
    template=pathlib.Path(__file__).with_name("jarvis-browser.nft").read_text()
    for key, value in {"$dns4":str(dns), "$proxy_uid":str(uid),
                       "$extra_deny4":", ".join(extra[4]), "$extra_deny6":", ".join(extra[6])}.items():
        template=template.replace(key,value)
    return (template,
            f"nameserver {dns}\noptions timeout:2 attempts:2\n",
            f"JB_EGRESS_DENY_IPS={','.join(sorted(str(ip) for ip in addresses))}\nJB_EGRESS_DNS={dns}\n"
            f"JB_EGRESS_DENY_CIDRS={','.join(sorted(str(n) for n in networks))}\n")
if __name__ == '__main__':
    import pwd
    config, output=map(pathlib.Path,sys.argv[1:3])
    st=config.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid or st.st_mode & 0o022: raise RuntimeError("unsafe policy.json")
    parts=render(json.loads(config.read_text()),pwd.getpwnam('jb-egress').pw_uid)
    for name,data in zip(('host.nft','resolv.conf','egress.env'),parts):
        (output/name).write_text(data)
