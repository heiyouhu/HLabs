const {_electron,chromium}=require('../../../网页版/node_modules/playwright')
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),http=require('node:http'),{spawn}=require('node:child_process')
const root=path.resolve(__dirname,'../..')
const test=fs.mkdtempSync(path.join(__dirname,'profiles-'))

const user=path.join(test,'user')
fs.mkdirSync(user)
const home=path.join(user,'data')

fs.writeFileSync(path.join(user,'server-port.json'),JSON.stringify({serverPort:39715}))
const port=39716
const web=spawn(process.execPath,['dist/server.js'],{cwd:path.join(root,'../网页版'),env:{...process.env,HOST:'127.0.0.1',PORT:String(port),HLABS_DSH_DISABLED:'1',HLABS_DSH_NO_INHERIT:'1',HLABS_DATA_HOME:home,HLABS_DSH_HOME:path.join(test,'dsh'),HLABS_LOCAL_PROFILE:'1'},stdio:['ignore','ignore','pipe']})
web.stderr.on('data',buf=>console.log('web error',String(buf).slice(0,100)))
let seen=false
const fake='fixture-profile-only'
const model=http.createServer((req,res)=>{
 seen=req.headers.authorization==='Bearer '+fake
 res.writeHead(seen?200:403,{'Content-Type':'application/json'})
 res.end(JSON.stringify({model:'jarvis-demo',choices:[{message:{role:'assistant',content:'OK'}}]}))
}).listen(39717,'127.0.0.1')
let browser, app
const delay=t=>new Promise(r=>setTimeout(r,t))
async function until(fn,n=100){
 for(let i=0;i<n;i++){if(await fn())return;await delay(200)}
 throw Error('timeout '+String(fn).slice(0,135))
}
;(async()=>{
 browser=await chromium.launch({channel:'chrome',headless:true})
 const a=await browser.newPage({viewport:{width:1280,height:840}})
 a.on('pageerror',e=>console.log('chrome page error',e.message))
 await a.goto('http://127.0.0.1:'+port+'/')
 await a.waitForSelector('#jarvis',{timeout:7000})
 await until(()=>a.evaluate(async()=>{await window.HLabsStorage.getSetting('modelSettings');return true}).catch(()=>false))
 await a.evaluate(async apiKey=>{
 const s=window.HLabsStorage
 const provider={name:'Test',id:'local-demo',baseUrl:'http://127.0.0.1:39717/v1',apiKey,apiFormat:'openai',models:[{id:'jarvis-demo',displayName:'Jarvis Demo'},{id:'demo-2',displayName:'Demo 2'}]}
 localStorage.setItem('hlabs_model','jarvis-demo')
 await s.setSetting('modelSettings',{customProviders:[provider],disabledModels:[]})
 await s.saveMemory('两端共享记忆测试')
 await s.saveConversation({title:'来自网页的对话',id:'cross-a',createdAt:Date.now(),updatedAt:Date.now(),messages:[{role:'user',content:'隔离测试'}]})
 await s.syncLocalModels()
 await window.HLabsSync.syncOnce()
 },fake)
 await until(()=>fs.existsSync(path.join(home,'local-models-v1.json')))
 console.log('chrome saved local profile')
 const executablePath=process.env.HLABS_QA_APP||require('../../../scripts/open.mjs').executablePath
 app=await _electron.launch({executablePath,args:['--user-data-dir='+user],env:{...process.env,HLABS_QA:'1'},timeout:35000})
 assert.equal(await app.evaluate(({app})=>app.getPath('userData')),user)
 let b;await until(()=>b=app.windows().find(w=>w.url().startsWith('http://127.0.0.1:39715/')))
 b.on('pageerror',e=>console.log('desktop error',e.message))
 b.on('response',r=>{if(r.url().includes('/sync/device'))console.log('profile status',r.status())})
 await b.waitForSelector('#jarvis',{timeout:6500})
 await until(()=>b.evaluate(async()=>{await window.HLabsStorage.getSetting('modelSettings');return true}).catch(()=>false))
 const probe=async page=>page.evaluate(async()=>({
   models:(await window.HLabsStorage.getSetting('modelSettings'))?.customProviders?.length,
   selected:localStorage.getItem('hlabs_model'),
   memories:(await window.HLabsStorage.listMemories()).length,
   chats:(await window.HLabsStorage.listConversationHeaders()).length}))
 console.log('desktop first',await probe(b))
 await until(async()=>{const v=await probe(b);return v.models===1&&v.memories===1&&v.chats===1&&v.selected==='jarvis-demo'})
 assert.equal(await b.locator('#jarvis:visible').count(),1)
 assert.equal(await b.locator('#desktop-tasks,#local-mic,#local-voice,#skydive').count(),0)
 const result=await b.evaluate(async()=>{
 const p=(await window.HLabsStorage.getSetting('modelSettings')).customProviders[0]
 const post=async baseUrl=>(await fetch('/api/providers/test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({apiKey:p.apiKey,baseUrl,model:'jarvis-demo',apiFormat:'openai'})})).status
 return [p.apiKey.startsWith('hlabs-ref-'),await post(p.baseUrl),await post(p.baseUrl+'/different')]
 })
 console.log('reference, pinned target, other target',result,seen)
 assert.deepEqual(result,[true,200,409]);assert(seen)
 assert(!fs.readFileSync(path.join(home,'sync-store.json'),'utf8').includes(fake))
 assert.equal(fs.statSync(path.join(home,'local-models-v1.json')).mode&0o777,0o600)
 // Complete a stale web catalog lookup after the desktop changes selection.
 let releaseCatalog
 const gate=new Promise(resolve=>{releaseCatalog=resolve})
 let pending=false
 await a.route('**/api/providers/model-meta?*',async route=>{
   pending=true
   await gate
   await route.fulfill({json:{metas:{'jarvis-demo':{},'demo-2':{}}}})
 })
 await a.reload()
 await a.waitForSelector('#input-content')
 await a.locator('#input-content').fill('保留这份草稿')
 await b.locator('#model-control-btn').click({timeout:8000})
 await b.locator('#mode-control-menu [data-section="model"]').click({timeout:4000})
 await b.locator('#mode-control-menu [data-model="demo-2"]').click({timeout:4000})
 assert.match(await b.locator('#model-control-label').innerText(),/Demo 2|demo-2/i)
 await b.evaluate(async()=>{
 const s=window.HLabsStorage
 const settings=await s.getSetting('modelSettings')
 settings.customProviders[0].name='跨端配置'
 await s.setSetting('modelSettings',settings)
 await s.saveMemory('桌面更新')
 await s.saveConversation({title:'来自桌面的对话',id:'cross-b',createdAt:Date.now(),updatedAt:Date.now(),messages:[{role:'user',content:'隔离测试 B'}]})
 })
 await until(()=>JSON.parse(fs.readFileSync(path.join(home,'local-models-v1.json'))).selected==='demo-2')
 releaseCatalog()
 console.log('delayed catalog request',pending)
 await until(async()=>{const v=await probe(a);return v.memories===2&&v.chats===2&&v.selected==='demo-2'})
 console.log('web received',await probe(a))
 await a.waitForTimeout(400)
 assert.equal(await a.locator('#input-content').innerText(),'保留这份草稿')
 const label=await a.locator('#model-control-label').innerText()
 console.log('web label',label)
 assert.match(label,/Demo 2|demo-2/i)
 await a.screenshot({path:path.join(__dirname,'web.png')})
 await b.screenshot({path:path.join(__dirname,'desktop.png'),scale:'css'})
 const r=await fetch('http://127.0.0.1:'+port+'/api/sync/device',{method:'POST',headers:{'Content-type':'application/json'},body:'{}'})
 assert.equal(r.status,403)
 console.log('pass: isolated web and desktop, local model call, live reverse sync, draft, credential boundaries')
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{await browser?.close();await app?.close();web.kill();model.close()})
