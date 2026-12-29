import time,os,json,subprocess,urllib.request,base64,pathlib,socket
base=pathlib.Path(__file__).resolve().parent.parent
app=subprocess.check_output(['node',str(base.parent/'scripts/open.mjs'),'--path'],text=True).strip()
root=pathlib.Path(app)/'Contents/Resources/assistant'
rt=json.loads((root/'runtime.json').read_text())
def free():
    with socket.socket() as s:
        s.bind(('127.0.0.1',0));return str(s.getsockname()[1])
port=free()
def send(endpoint,payload=None):
    req=urllib.request.Request('http://127.0.0.1:'+port+endpoint,headers={'Content-Type':'application/json'},data=None if payload is None else json.dumps(payload).encode())
    try: return json.load(urllib.request.urlopen(req,timeout=110))
    except urllib.error.HTTPError as e: print(e.read()[:240]);raise
def ps():
    rows=subprocess.check_output(['ps','-axo','pid,ppid,rss,%cpu'],text=True).splitlines()[1:]
    matches=[r.split() for r in rows if str(p.pid) in r.split()[:2]]
    return dict(rssMiB=round(sum(int(a[2]) for a in matches)/1024),cpu=round(sum(float(a[3]) for a in matches),1))
def mark(title):
    print(title,ps(),[m["state"] for m in send('/health')['models'].values()],flush=True)
def wait(name,state):
    for _ in range(160):
        try:
            if send('/health')['models'][name]['state']==state:return
        except OSError:pass
        time.sleep(.25)
    raise Exception('timeout '+name)
for mode in ('0','1'):
    env=dict(os.environ,VELA_LLAMA_SERVER=rt['llama'],VELA_MODELS_ROOT=rt['models'],VELA_LLAMA_PORT=free(),HLABS_FUSION=mode,HLABS_MODEL_IDLE='6',PYTHONDONTWRITEBYTECODE='1')
    p=subprocess.Popen([rt['python'],str(root/'service/vela_daemon.py'),'--port',port],env=env,stdout=subprocess.DEVNULL,stderr=None)
    try:
        if mode=='0':
            wait('asr','ready')
            wait('deskforge','ready');time.sleep(2);mark('both_ready');continue
        wait('asr','sleeping');mark('idle')
        send('/v1/listen',dict(active=True));wait('asr','ready')
        time.sleep(2);mark('voice_only')
        img=base64.b64encode((pathlib.Path(rt['models']).parent/'samples/ui_login.png').read_bytes()).decode()
        for i in range(2):
            start=time.time()
            result=send('/v1/analyze',dict(screenshot_base64=img,question='屏幕上有什么？',context={}))
            print('analysis',i,round(time.time()-start,2),len(result['summary']),flush=True);mark('after_analysis')
        result=send('/v1/brief',dict(text='帮我修好它，屏幕参考：测试项目的 main.js 出现 ReferenceError: count is not defined。'))
        print('summary',result['summary'][:140],flush=True)
        wait('deskforge','sleeping');mark('vision_released')
        send('/v1/listen',dict(active=False));wait('asr','sleeping');mark('all_idle')
        send('/v1/listen',dict(active=True));wait('asr','ready');mark('reactivated')
    finally:p.terminate();p.wait(timeout=30)
