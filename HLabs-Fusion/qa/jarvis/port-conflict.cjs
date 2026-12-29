const { _electron } = require('../../../网页版/node_modules/playwright');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const executablePath = process.env.HLABS_QA_APP || require('../../../scripts/open.mjs').executablePath;
const delay = ms=>new Promise(r=>setTimeout(r,ms));
const checkWeb = async()=>assert.equal((await (await fetch('http://127.0.0.1:3001/api/health')).json()).status,'ok');
async function check(preferred,busy) {
  const user = fs.mkdtempSync(path.join(__dirname,'check-port-'));
  let app;
  try {
    if(preferred)fs.writeFileSync(path.join(user,'server-port.json'), JSON.stringify({serverPort:preferred}));
    app = await _electron.launch({executablePath,args:['--user-data-dir='+user],env:{...process.env,HLABS_QA:'1',HLABS_DSH_NO_INHERIT:'1'},timeout:30000});
    assert.equal(await app.evaluate(({app})=>app.getPath('userData')),user);
    let main;
    for(let i=0;i<120&&!main;i++){
      main=app.windows().find(w=>/^http:/.test(w.url()));
      if(!main)await delay(200);
    }
    assert(main);
    await main.waitForSelector('#jarvis');
    await main.waitForTimeout(500);
    const info=await main.evaluate(()=>window.hlabsDesktop.getInfo());
    assert.equal(info.preferredPort,preferred||3002);
    assert.equal(info.server.state,'ready');
    assert.equal(info.portChanged,Boolean(preferred||busy));
    assert.notEqual(info.server.port,3001);
    if(busy)assert.notEqual(info.server.port,3002);
    else assert.equal(info.server.port,3002);
    assert.equal(await main.locator('#hlabs-shell-overlay:visible').count(),0);
    await main.locator('#sidebar-toggle').click({timeout:3000});
    await main.waitForSelector('#sidebar.collapsed', {state:'attached',timeout:3000});
    await main.locator('#nav-toggle').click({timeout:3000});
    await main.waitForSelector('#sidebar:not(.collapsed)', {state:'attached',timeout:3000});
    await checkWeb();
    console.log('pass', {preferred:info.preferredPort,busy,port:info.server.port,overlay:false,sidebar:'interactive'});
  } finally {
    await app?.close();
    fs.rmSync(user,{recursive:true,force:true});
  }
}
(async()=>{
  await checkWeb();
  await check(3001,false);
  await check(null,false);
  const blocker=http.createServer((req,res)=>{res.writeHead(503);res.end()});
  await new Promise((resolve,reject)=>blocker.once('error',reject).listen(3002,'127.0.0.1',resolve));
  try {await check(null,true)} finally {blocker.closeAllConnections();blocker.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
