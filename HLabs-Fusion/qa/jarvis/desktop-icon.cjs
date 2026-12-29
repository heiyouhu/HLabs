const { _electron } = require('../../../网页版/node_modules/playwright');
const fs = require('node:fs'),path = require('node:path'),assert = require('node:assert/strict');
const user = fs.mkdtempSync(path.join(__dirname, 'icon-user-'));
const executablePath = process.env.HLABS_QA_APP || require('../../../scripts/open.mjs').executablePath;
let app;
(async()=>{
  app = await _electron.launch({executablePath,args:['--user-data-dir='+user],env:{...process.env, HLABS_QA:'1', HLABS_DSH_NO_INHERIT:'1'},timeout:35000});
  assert.equal(await app.evaluate(({app})=>app.getPath('userData')),user);
  let main;
  for(let i=0;i<100&&!main;i++){
    main=app.windows().find(w=>/^http:/.test(w.url()));
    if(!main) await new Promise(r=>setTimeout(r,200));
  }
  const icon=main.locator('#jarvis');
  await icon.waitFor({state:'visible',timeout:10000});
  // Stop just before Swift would start recording on this Mac.
  await app.evaluate(()=>{
    const socket = process.getBuiltinModule('net').Socket.prototype;
    const write=socket.write;
    globalThis.qaCount=0;
    socket.write=function(chunk,...args) {
      if (typeof chunk==='string' && chunk.trim()==='{"kind":"voice","text":""}') {
        globalThis.qaCount++; return true;
      }
      return write.call(this,chunk,...args);
    };
  });
  await icon.click();
  for (let i=0;i<100&&!(await app.evaluate(()=>globalThis.qaCount));i++) await main.waitForTimeout(100);
  assert.equal(await app.evaluate(()=>globalThis.qaCount),1);
  assert(!app.windows().some(w=>w.url().includes('center.html')));
  console.log('pass: trusted logo click sent one Jarvis voice command without opening task center. Stopped at native pipe before recording.');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{await app?.close();fs.rmSync(user,{recursive:true,force:true})});
