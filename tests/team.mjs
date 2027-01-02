import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const fresh=()=>fs.mkdtempSync(path.join(os.tmpdir(),"cb-team-"));
export async function team(dir=fresh(),sid="team-test",live=false){
  const cwd=path.join(dir,"repo");
  if(!fs.existsSync(cwd)){
    fs.mkdirSync(cwd);
    const git=(...args)=>execFileSync("git",args,{cwd,windowsHide:true});
    git("init","-q");
    fs.writeFileSync(path.join(cwd,"tracked.txt"),"original\n");
    git("add",".");
    git("-c","user.name=Test","-c","user.email=test@example.invalid","-c","commit.gpgsign=false","commit","-qm","init");
  }
  const client=new Client({name:"team-test",version:"1"});
  const tr=new StdioClientTransport({command:process.execPath,args:[path.resolve(process.env.OVERSEER_TEST_PACKAGE||".","src/server.mjs"),"--data-dir",path.join(dir,"data")],
    env:{...process.env,...(live?{}:{CODEBUDDY_BINARY_PATH:path.resolve("tests/fixtures/fake-codebuddy.mjs"),CODEBUDDY_CONFIG_DIR:dir}),CODEBUDDY_OVERSEER_DISABLE_UPDATE_CHECK:"1"}});
  await client.connect(tr);
  const call=async(action,opts={})=>{
    const r=await client.callTool({name:"codebuddy_batch",arguments:{session_id:sid,batch_id:"demo",action,...opts},_meta:{conversationId:sid}});
    if(r.isError)throw Error(r.content[0].text);
    return r.structuredContent;
  };
  const create=tasks=>call("create",{model:live?"hy4.1-flash":"fake-official",cwd,parallel:10,tasks});
  const wait=async()=>{
    for(let i=0;i<(live?600:180);i++){
      const s=await call("status");
      if(!s.tasks.some(x=>x.state==="running"))return s;
      await new Promise(r=>setTimeout(r,250));
    }
    throw Error("timeout "+dir);
  };
  const step=(action,b,role,note="checked")=>call(action,{revision:b.revision,role,note});
  return {dir,cwd,client,step,call,create,wait};
}
