#!/usr/bin/env python3
"""Probe the real Pi CLI, builder and crash cleanup without a model turn."""

import argparse
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PROBE = r'''
import {CodexAssistant} from "./codex-assistant";
import {assertDevelopmentInputs,containerArguments,developmentEnvironment} from "./development-runtime";
import {readFileSync,writeFileSync} from "node:fs";
const [workspace,progress,codexState,name]=process.argv.slice(2);
const assistant=new CodexAssistant({stateDir:codexState,workspaceDir:workspace,developerMode:true,
  timeoutMs:15000,readOnlyRoots:["/usr/local/lib/yonaro"],
  privateRoots:["/home/yonaro-dev/.codex","/home/yonaro-dev/.local/state/yonaro-development",
    "/home/kanchan","/etc/yonaro-development","/srv/yonaro-dev/releases","/run/user","/run/dbus"]});
try {await assistant.warmup();} finally {assistant.close();}
assertDevelopmentInputs(workspace);
const image=JSON.parse(readFileSync("/etc/yonaro-development/runtime.json","utf8")).image;
const args=containerArguments(workspace,image,name);
const options={cwd:"/",env:developmentEnvironment(),stdout:"ignore",stderr:"ignore"};
for(const command of [["bun","test"],["bun","build","./app.ts","--target=browser","--outdir=/tmp/build"]]){
  if(await Bun.spawn([...args,...command],options).exited!==0)throw new Error("Isolated build probe failed");
}
writeFileSync(progress,JSON.stringify({actualCliThreadReady:true,testsPassed:true,buildPassed:true,
  modelTurnCalled:false,noControlSecrets:!["YONARO_DEVELOPMENT_TOKEN","STACKCHAN_DEVICE_TOKEN",
  "STACKCHAN_ADMIN_TOKEN"].some(key=>process.env[key])}),{mode:0o600});
await Bun.spawn([...args,"bun","-e","setInterval(()=>{},1000)"],options).exited;
'''

REMOTE = r'''
from pathlib import Path
import json,os,pwd,shutil,subprocess,time,urllib.request,uuid
entry=pwd.getpwnam('yonaro-dev')
runtime='/run/user/'+str(entry.pw_uid)
base=['runuser','-u','yonaro-dev','--','env','-i','HOME='+entry.pw_dir,
      'PATH=/usr/local/lib/yonaro:/usr/bin:/bin','XDG_RUNTIME_DIR='+runtime,
      'DBUS_SESSION_BUS_ADDRESS=unix:path='+runtime+'/bus']
settings=json.loads(Path('/etc/yonaro-development/projects.json').read_text())
if settings['enabled']:
    raise RuntimeError('This infrastructure probe requires development to be disabled')
token=Path('/etc/yonaro-development/worker.env').read_text().strip().split('=',1)[1]
request=urllib.request.Request('http://127.0.0.1:18081/status',headers={'Authorization':'Bearer '+token})
def wait_worker():
    deadline=time.monotonic()+15
    while time.monotonic()<deadline:
        try:
            status=json.load(urllib.request.urlopen(request,timeout=2))
            if not status['ready'] and not status['busy']:
                return
        except (OSError,ValueError):
            pass
        time.sleep(.1)
    raise RuntimeError('Development supervisor did not finish startup cleanup')
wait_worker()
running=json.loads(subprocess.check_output(base+['podman','ps','--format=json'],cwd='/',text=True))
if running:
    raise RuntimeError('Existing containers must stop before this probe')
if COLD:
    subprocess.run(['systemctl','stop','yonaro-development.service'],check=True,timeout=45)
    subprocess.run(['systemctl','stop','yonaro-container-runtime.service'],check=True,timeout=10)
    subprocess.run(base+['podman','system','migrate'],cwd='/',capture_output=True,check=True,timeout=20)
    subprocess.run(['systemctl','start','yonaro-container-runtime.service'],check=True,timeout=20)
    subprocess.run(['systemctl','start','yonaro-development.service'],check=True,timeout=20)
    wait_worker()

identifier=str(uuid.uuid4())
unit='yonaro-job-'+identifier
name='yonaro-build-'+identifier
state=Path(settings['stateDir'])/('runtime-probe-'+identifier)
state.mkdir(mode=0o700);os.chown(state,entry.pw_uid,entry.pw_gid)
workspace=Path('/srv/yonaro-dev/workspaces/web-app/.tmp')/('runtime-probe-'+identifier)
workspace.parent.mkdir(exist_ok=True,mode=0o700)
os.chown(workspace.parent,entry.pw_uid,entry.pw_gid)
workspace.mkdir(mode=0o700);os.chown(workspace,entry.pw_uid,entry.pw_gid)
# These are disposable test inputs, never an application or a preview release.
for filename,content in {
    'app.ts':'export const add = (a: number, b: number) => a + b;\n',
    'app.test.ts':'import {expect,test} from "bun:test"; import {add} from "./app"; test("addition",()=>expect(add(2,3)).toBe(5));\n',
}.items():
    path=workspace/filename;path.write_text(content);path.chmod(0o600)
    os.chown(path,entry.pw_uid,entry.pw_gid)
for filename in ['.git','.codex']:
    path=workspace/filename;path.mkdir(mode=0o700);os.chown(path,entry.pw_uid,entry.pw_gid)
script=Path('/usr/local/lib/yonaro/.runtime-probe.js')
progress=state/'progress.json'
try:
    script.write_text(SOURCE);script.chmod(0o644)
    command=base+['systemd-run','--user','--quiet','--collect','--unit='+unit,
        '--property=NoNewPrivileges=yes','--property=MemoryMax=1G','--property=CPUQuota=100%',
        '--property=TasksMax=128','--property=OOMPolicy=kill','--property=RuntimeMaxSec=90s',
        '--property=TimeoutStopSec=1s','--property=KillMode=mixed',
        '--setenv=HOME='+entry.pw_dir,'--setenv=PATH=/usr/local/lib/yonaro:/usr/bin:/bin',
        '--setenv=STACKCHAN_CODEX_BIN=/usr/local/lib/yonaro/codex',
        '--setenv=XDG_RUNTIME_DIR='+runtime,'--setenv=DBUS_SESSION_BUS_ADDRESS=unix:path='+runtime+'/bus',
        '/usr/local/lib/yonaro/bun',str(script),str(workspace),str(progress),str(state/'codex'),name]
    subprocess.run(command,cwd='/',check=True)
    deadline=time.monotonic()+40;pid=None
    while time.monotonic()<deadline:
        if progress.exists():
            found=subprocess.run(base+['podman','--cgroup-manager=cgroupfs','inspect','--format={{.State.Pid}}',name],
                                 cwd='/',capture_output=True,text=True)
            if found.returncode==0 and found.stdout.strip().isdigit() and int(found.stdout.strip())>0:
                pid=int(found.stdout.strip());break
        time.sleep(.1)
    if not pid:
        raise RuntimeError('Restricted CLI/build did not reach the crash probe; raw diagnostics omitted')
    checks=json.loads(progress.read_text())
    checks['containerSharesJobCgroup']=unit+'.service' in Path('/proc/'+str(pid)+'/cgroup').read_text()
    if not checks['containerSharesJobCgroup']:
        raise RuntimeError('Container escaped the owning job cgroup')
    subprocess.run(base+['systemctl','--user','kill','--kill-whom=main','--signal=KILL',unit+'.service'],
                   cwd='/',check=True)
    deadline=time.monotonic()+5
    while Path('/proc/'+str(pid)).exists() and time.monotonic()<deadline:
        time.sleep(.1)
    checks['containerStoppedAfterMainCrash']=not Path('/proc/'+str(pid)).exists()
    subprocess.run(['systemctl','restart','yonaro-development.service'],check=True,timeout=45)
    # Type=simple can report active before startup cleanup finishes.
    wait_worker()
    exists=subprocess.run(base+['podman','--cgroup-manager=cgroupfs','container','exists',name],
                          cwd='/',capture_output=True)
    checks['orphanContainerRemovedOnSupervisorRestart']=exists.returncode==1
    checks['runtimePreparationActive']=subprocess.run(
        ['systemctl','is-active','--quiet','yonaro-container-runtime.service']).returncode==0
    checks['coldNamespaceTested']=COLD
    print(json.dumps(checks,indent=2))
    if not all(value for key,value in checks.items() if key not in ['modelTurnCalled','coldNamespaceTested']):
        raise RuntimeError('A runtime isolation boundary did not hold')
finally:
    subprocess.run(base+['systemctl','--user','stop',unit+'.service'],cwd='/',capture_output=True,timeout=15)
    subprocess.run(base+['podman','--cgroup-manager=cgroupfs','rm','--force','--ignore',name],
                   cwd='/',capture_output=True,timeout=10)
    script.unlink(missing_ok=True)
    shutil.rmtree(workspace)
    shutil.rmtree(state)
'''


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--host',default='stackchan-server.local')
    parser.add_argument('--cold',action='store_true')
    args=parser.parse_args()
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9.:-]*',args.host):
        raise SystemExit('Expected a plain host name or IP address')
    with tempfile.TemporaryDirectory(prefix='yonaro-runtime-probe-') as temporary:
        # Resolve imports from the channel without placing application files there.
        source=PROBE.replace('"./codex-assistant"',repr(str(ROOT/'channels/stackchan/codex-assistant.ts')))
        source=source.replace('"./development-runtime"',repr(str(ROOT/'channels/stackchan/development-runtime.ts')))
        entry=Path(temporary)/'probe.ts';entry.write_text(source)
        output=Path(temporary)/'probe.js'
        subprocess.run(['bun','build',str(entry),'--target=bun','--outfile='+str(output)],check=True)
        remote='SOURCE='+repr(output.read_text())+'\nCOLD='+repr(args.cold)+'\n'+REMOTE
        subprocess.run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=5',
                        '-o','HostKeyAlias=stackchan-server.local','-o','StrictHostKeyChecking=yes',
                        'kanchan@'+args.host,'sudo','-n','python3','-'],input=remote,text=True,check=True)


if __name__=='__main__':
    main()
