import assert from "node:assert/strict";
import { _electron } from "playwright-core";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = await mkdtemp(join(tmpdir(), "aporiax-local-114-"));
const profile = join(root,"profile"), workspacePath=join(root,"workspace");
await Promise.all([mkdir(workspacePath),mkdir(profile)]);
const env = { ...process.env, APPDATA:profile, LOCALAPPDATA:profile };
for (const k of Object.keys(env)) if (/^(?:APORIA|PORTABLE_|DEEPSEEK|OPENAI_|CODEX_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/i.test(k)) delete env[k];
const calls=[];
const server=createServer(async(req,res)=>{
  let text="";
  for await (const chunk of req) text+=chunk;
  const body=JSON.parse(text);
  calls.push([req.url,body.model,req.headers.authorization||""]);
  const delta={content:"Local application test complete."};
  res.writeHead(200,{"Content-Type":"text/event-stream"});
  res.end("data: "+JSON.stringify({choices:[{delta,finish_reason:"stop"}]})+"\n\ndata: [DONE]\n\n");
});
let app;
try {
  await new Promise(done=>server.listen(0,"127.0.0.1",done));
  app=await _electron.launch({executablePath:resolve(process.argv[2]),args:["--user-data-dir="+profile,"--disable-gpu"],env,timeout:22000});
  const result=await app.evaluate(({app})=>[app.getName(),app.getVersion(),app.isPackaged,app.getPath("userData")]);
  assert.deepEqual(result,["AporiaX Local","1.1.4",true,profile]);
  const page=await app.firstWindow();
  await page.waitForFunction(()=>window.desktop?.providers?.list && window.desktop?.harness?.run != null,null,{timeout:10000});
  const exposed=await page.evaluate(()=>Object.keys(window.desktop));
  for (const key of ["account","personalChatGPT","communityMarket","update"]) assert(!exposed.includes(key));
  assert.deepEqual(await page.evaluate(()=>window.desktop.providers.list()),[]);
  for (const [modelId, apiKey] of [["local-test",""],["api-test","mock-key-do-not-use"]]) {
    const config={name:modelId,baseUrl:"http://127.0.0.1:"+server.address().port+"/v1",models:[modelId],apiKey};
    const provider=await page.evaluate(input=>window.desktop.providers.save(input),config);
    const id=randomUUID(),prompt="Say hello.";
    const task=await page.evaluate(input=>window.desktop.harness.run(input),{
      runId:id,taskId:id,assistantId:id+"-reply",sourceUserId:id+"-input",workspacePath,
      providerId:provider.id,modelId,prompt,language:"en",permission:"read-only",
      messages:[{id:id+"-input",role:"user",content:prompt}]
    });
    console.log(modelId,task.status,task.content?.slice(0,170));
    assert.equal(task.status,"completed");
    assert.deepEqual(calls.at(-1),["/v1/chat/completions",modelId,apiKey ? "Bearer "+apiKey : ""]);
  }
  assert(!(await readFile(join(profile,"aporiax-providers.json"),"utf8")).includes("mock-key-do-not-use"));
  console.log("PASS Local 1.1.4 packaged app, clean IPC and two loopback model conversations.");
} finally {
  await app?.close();
  server.closeAllConnections();
  server.close();
}
