# later_fixes.py <project> <workers> <seconds> : a list of hidden bugs from later fixes. A fix counts when its own test
# fails on the old code and passes once only the fix is added, and it breaks no other test in those files. No model.
import subprocess as sp, json, os, re, sys, queue, threading, time, collections, shutil
S=os.environ.get('SUITE','/tmp/suite')
CFG={
 'agents':dict(git='openai-agents-python',src=lambda f:f.startswith('src/') and f.endswith('.py'),test=lambda f:f.startswith('tests/'),run=lambda f:re.search(r'(^|/)test_[^/]*\.py$',f),
   cmd=lambda fs:[S+'/venv-agents/bin/python','-m','pytest','-q','-p','no:cacheprovider','--tb=line',*fs],env={'PYTHONPATH':'src','OPENAI_API_KEY':'none'},
   fails=lambda o:re.findall(r'^(?:FAILED|ERROR) (\S+)',o,re.M),broken=lambda o:'ERROR collecting' in o or 'errors during collection' in o),
 'hono':dict(git='hono',src=lambda f:f.startswith('src/') and re.search(r'\.tsx?$',f) and '.test.' not in f,test=lambda f:'.test.' in f or f.startswith('runtime-tests/'),run=lambda f:'.test.' in f and f.startswith('src/'),
   cmd=lambda fs:['node_modules/.bin/vp','test','--run','--project','main','--reporter=verbose',*fs],env={},
   fails=lambda o:[re.sub(r'\s+\d+m?s$','',x) for x in re.findall(r'^\s*(?:FAIL|×)\s+(.*)$',o,re.M)],broken=lambda o:'Failed Suites' in o),
 'crush':dict(git='crush',src=lambda f:f.endswith('.go') and not f.endswith('_test.go'),test=lambda f:f.endswith('_test.go') or '/testdata/' in f,run=lambda f:f.endswith('_test.go'),
   cmd=lambda fs:['/usr/local/go/bin/go','test','-count=1','-timeout','80s',*sorted({'./'+os.path.dirname(f) for f in fs})],env={'GOPATH':S+'/gopath','GOCACHE':S+'/gocache','GOFLAGS':'-mod=mod','GOPROXY':'off','GOTOOLCHAIN':'local'},
   fails=lambda o:re.findall(r'^\s*--- FAIL: (\S+)',o,re.M),broken=lambda o:'[build failed]' in o or '[setup failed]' in o)}
name=sys.argv[1]; c=CFG[name]; N=int(sys.argv[2]); BUD=float(sys.argv[3]); G=f"{S}/git/{c['git']}"; T0=time.time()
def g(wt,*a,inp=None): return sp.run(['git','-C',wt,*a],capture_output=True,input=inp)
base=g(G,'rev-list','-1','--before=2026-12-08T12:00:00Z','HEAD').stdout.decode().strip()
rows=[];cur=None
for l in g(G,'log','--no-merges','--format=@%H\t%cs\t%s','--name-status',base+'..HEAD').stdout.decode().splitlines():
    if l.startswith('@'): h,d,s=l[1:].split('\t',2); cur=dict(h=h,d=d,s=s,f=[]); rows.append(cur)
    elif l: cur['f'].append(l.split('\t'))
C=[]
for r in rows:
    if not re.search(r'^\W*(bug)?fix|\bfix(es|ed)?\b',r['s'],re.I): continue
    src=[f for f in r['f'] if c['src'](f[-1])]; t=[f[-1] for f in r['f'] if c['test'](f[-1])]
    if 1<=len(src)<=3 and any(c['run'](x) for x in t) and all(f[0]=='M' for f in src): C.append(dict(h=r['h'],d=r['d'],s=r['s'],src=[f[-1] for f in src],tst=t))
P=f'{S}/try-{name}.json'; done=json.load(open(P)) if os.path.exists(P) else {}
print(name,'base',base[:9],'commits',len(rows),'candidates',len(C),'done',len(done),flush=True)
q=queue.Queue(); [q.put(x) for x in C if x['h'] not in done]; lock=threading.Lock()
def run(wt,files,i):
    home=f'{S}/home-{name}{i}'; os.makedirs(home+'/tmp',exist_ok=True)
    fs=[f for f in files if c['run'](f) and os.path.exists(f'{wt}/{f}')]
    env={'HOME':home,'TMPDIR':home+'/tmp','PATH':'/root/.bun/bin:/opt/node22/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin','CI':'1','NO_COLOR':'1',**c['env']}
    jail=['nice','-n','15','bwrap','--unshare-all','--die-with-parent','--clearenv','--ro-bind','/','/','--tmpfs','/mnt','--proc','/proc','--dev','/dev','--bind',S,S,'--chdir',wt]
    for k,v in env.items(): jail+=['--setenv',k,v]
    try: p=sp.run(jail+c['cmd'](fs),capture_output=True,text=True,timeout=150)
    except sp.TimeoutExpired: return None
    o=p.stdout+p.stderr; return dict(code=p.returncode,broken=bool(c['broken'](o)),fails=sorted(set(c['fails'](o))),tail=o[-400:] if p.returncode else '')
def work(i):
    wt=f'{S}/w-{name}{i}'
    if not os.path.exists(wt):
        with lock: g(G,'worktree','add','-q','--detach',wt,base)
    if name=='hono' and not os.path.exists(wt+'/node_modules'): os.symlink(f'{S}/hono-base/node_modules',wt+'/node_modules')
    while time.time()-T0<BUD:
        try:x=q.get_nowait()
        except queue.Empty:return
        h=x['h']; g(wt,'reset','-q','--hard',base); g(wt,'clean','-fdq','-e','node_modules'); r={}
        def ap(paths):
            d=g(G,'diff','--binary',h+'~',h,'--',*paths).stdout
            return not d or g(wt,'apply','--3way','--whitespace=nowarn',inp=d).returncode==0
        if not ap(x['tst']): r['why']='test does not apply'
        else:
            a=run(wt,x['tst'],i); r['before']=a
            if a is None: r['why']='timeout'
            elif a['code']==0: r['why']='passes on old code'
            elif not ap(x['src']): r['why']='fix does not apply'
            else:
                b=run(wt,x['tst'],i); r['after']=b
                if b is None: r['why']='timeout'
                elif b['broken']: r['why']='does not load with the fix'
                elif a['broken']: r['why']='test needs new code'
                else:
                    r['cured']=[f for f in a['fails'] if f not in b['fails']]; r['why']='KEY' if r['cured'] and set(b['fails'])<=set(a['fails']) else 'not cured'
        with lock: done[h]=dict(r,s=x['s'],d=x['d'],src=x['src'],tst=x['tst']); json.dump(done,open(P,'w'),indent=0)
ts=[threading.Thread(target=work,args=(i,)) for i in range(N)]; [t.start() for t in ts]; [t.join() for t in ts]
print(len(done),'of',len(C),dict(collections.Counter(v['why'] for v in done.values())),round(time.time()-T0),'s')
