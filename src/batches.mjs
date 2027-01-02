import fs from "node:fs";
import path from "node:path";
import {randomBytes,createHash} from "node:crypto";
import {z} from "zod";
import {findDirectWriteConflict,loadJsonStrict,saveJson,withFileLock,SESSION_ID_SCHEMA} from "./job-store.mjs";
import {inputCommit,baseline,clean,artifact,integrate,verifyDelivery} from "./delivery.mjs";

const name=z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const taskSpec=z.object({
  role:name, prompt:z.string().trim().min(1).max(16000),
  depends:z.array(name).default([]),
  review_of:name.optional().describe("Read-only review of the accepted delivery snapshot"),
  files:z.array(z.string().min(1).max(512)).max(200).default([]).describe("Exact repo-relative files owned by this writer. Empty means read-only."),
  model:z.string().trim().min(1).max(120).optional()
}).strict();
const schema={
  action:z.enum(["create","status","advance","accept","rework","integrate","finish","cancel"]),
  session_id:SESSION_ID_SCHEMA, batch_id:name.optional(), role:name.optional(),
  revision:z.number().int().nonnegative().optional().describe("Required for all mutations after create, except cancel"),
  cwd:z.string().optional(), tasks:z.array(taskSpec).min(1).max(64).optional(),
  model:z.string().trim().min(1).max(120).optional().describe("Exact approved model ID, required on create"),
  parallel:z.number().int().min(1).max(16).default(4),
  minutes:z.number().int().min(1).max(1440).default(60),
  retries:z.number().int().min(0).max(5).default(1),
  note:z.string().trim().min(1).max(8000).optional().describe("Observed review evidence, rework instruction or final test result"),
};
function requireThat(ok,msg){if(!ok)throw Error(msg)}
function create(a,sid) {
  requireThat(a.batch_id && a.tasks && a.model && a.cwd && path.isAbsolute(a.cwd),"需要 batch_id、tasks、明确的 model 和绝对 cwd");
  const cwd=fs.realpathSync(a.cwd);
  requireThat(fs.statSync(cwd).isDirectory(),"工作区不可用");
  const roles=new Map(),paths=new Set();
  for(const t of a.tasks){
    requireThat(!roles.has(t.role),"角色名重复");
    t.model??=a.model;
    if(t.review_of){
      requireThat(!t.files.length && roles.get(t.review_of)?.files.length,"复审必须指向前置写入者并保持只读");
      t.depends=[...new Set([...t.depends,t.review_of])];
    }
    requireThat(t.depends.every(d=>roles.has(d)),"请按依赖顺序排列角色，禁止循环或缺失依赖");
    for(const file of t.files){
      const key=file.toLowerCase();
      requireThat(!/[\\:\x00-\x1f]/.test(file) && !key.split("/").some(x=>["",".","..",".git"].includes(x)||/[ .]$/.test(x)) && !paths.has(key),"路径非法或存在重复写入者");
      paths.add(key);
    }
    roles.set(t.role,t);
  }
  const base=paths.size?baseline(cwd):undefined;
  if(base) clean(cwd,base);
  return {id:a.batch_id,sid,cwd,base,parallel:a.parallel,retries:a.retries,
    deadline:Date.now()+a.minutes*60000,phase:"active",revision:0,tasks:a.tasks};
}

function view(b,jobs) {
  const tasks=b.tasks.map(t=>{
    const j=jobs.find(j=>j.jobId===t.job && j.sessionId===b.sid);
    const waiting=t.depends.filter(d=>!b.tasks.find(x=>x.role===d).accepted);
    const state=t.accepted?"accepted":t.block?"blocked":t.job?(
      !j || j.whipCount!==(t.turn??0)?"uncertain":j.status==="completed"?"review":j.status
    ):waiting.length?"waiting":"ready";
    return {role:t.role,state,waiting,job:t.job,reason:t.block||j?.error,
      cwd:j?.cwd,turn:j?.whipCount,model:t.model,files:t.files,review_of:t.review_of,evidence:t.accepted,inputBase:t.inputBase,digest:t.digest};
  });
  return {batch_id:b.id,phase:b.phase,revision:b.revision,deadline:b.deadline,cwd:b.cwd,base:b.base,
    parallel:b.parallel,tasks,patch:b.patch,verification:b.verification};
}

export function createBatches({store,instance,startJob,startWhip,abortJob,resolveModelArg,session,reconcileIfNeeded}){
  const dir=path.join(store.DATA_DIR,"batches");
  const file=sid=>path.join(dir,createHash("sha256").update(sid).digest("hex")+".json");
  const load=sid=>loadJsonStrict(file(sid),null);
  const terminal=b=>["finished","cancelled"].includes(b.phase);
  function panel(sid,jobs){
    const b=load(sid);
    if(!b||terminal(b))return null;
    const {batch_id,phase,tasks}=view(b,jobs);
    return {batch_id,phase,tasks:tasks.map(({role,state,waiting,job,reason})=>({role,state,waiting,job,reason}))};
  }
  function release(b){
    store.updateJobs(jobs=>{
      for(const j of jobs)if(j.sessionId===b.sid&&j.batchId===b.id){delete j.batchId;delete j.batchDeadline;}
      return [];
    });
  }
  async function handle(a,extra){
    const sid=session(a,extra), op=a.action;
    fs.mkdirSync(dir,{recursive:true});
    reconcileIfNeeded();
    if(op==="advance"||op==="rework"){
      const old=load(sid);
      requireThat(old?.id===a.batch_id && old && old.revision===a.revision,"请先读取当前批次版本");
      for(const id of new Set(old.tasks.map(t=>t.model))){
        const model=await resolveModelArg(id);
        requireThat(model.ok && model.modelId===id,"模型不可用或并非精确 ID："+id);
      }
    }
    // No asynchronous work while holding the batch lock. Job admission uses the same
    // synchronous critical section for normal calls, restarts and duplicated ticks.
    return withFileLock(file(sid)+".lock",instance,()=>{
      let b=load(sid);
      const persist=()=>{b.revision++;saveJson(file(sid),b,instance,{mode:0o600})};
      const snapshot=()=>view(b,store.loadJobsStrict());
      if(op==="create"){
        if(b?.id===a.batch_id&&b)return snapshot();
        requireThat(!b||terminal(b),"当前对话已有活动批次");
        const next=create(a,sid);
        const archive=file(sid)+"."+next.id+".done";
        requireThat(!fs.existsSync(archive),"已结束的批次 ID 不可重用");
        if(b)saveJson(file(sid)+"."+b.id+".done",b,instance,{mode:0o600});
        b=next;persist();return snapshot();
      }
      requireThat(b && b.sid===sid && (op==="status"&&!a.batch_id||a.batch_id===b.id),"未找到该会话的批次");
      if(op==="status" && b.phase!=="stopping")return snapshot();
      if(terminal(b)){release(b);return snapshot()}
      const jobs=store.loadJobsStrict().filter(j=>j.sessionId===sid&&j.batchId===b.id);
      const job=t=>jobs.find(j=>j.jobId===t.job);
      const task=role=>b.tasks.find(t=>t.role===role);
      const t=task(a.role);
      if(op==="cancel" || b.phase==="stopping"){
        if(b.phase!=="stopping"){b.phase="stopping";persist()}
        for(const j of jobs)if(j.status==="running")abortJob(j.jobId,sid,"批次停止",j.whipCount);
        if(!snapshot().tasks.some(x=>x.state==="running")){b.phase="cancelled";persist();release(b)}
        return snapshot();
      }
      requireThat(a.revision===b.revision,"版本已变化，请重新读取批次，禁止重复执行");
      requireThat(b.phase==="active"||op==="finish"&&b.phase==="testing","当前阶段禁止该操作");
      if(["advance","rework","integrate"].includes(op))
        requireThat(Date.now()<b.deadline,"批次已到期，停止新增派工及写入");
      const running=jobs.filter(j=>j.status==="running").length;
      if(op==="advance"){
        if(b.base) clean(b.cwd,b.base);
        let slots=b.parallel-running;
        for(const item of b.tasks){
          if(slots<=0 || Date.now()>=b.deadline)break;
          if(item.job||item.block||!item.depends.every(d=>task(d).accepted))continue;
          try{
            const ancestors=new Set(item.depends);
            for(const role of ancestors)for(const d of task(role).depends)ancestors.add(d);
            const sources=b.tasks.filter(x=>ancestors.has(x.role)&&x.files.length);
            const parts=sources.map(x=>{
              const v=artifact(b,job(x),x,dir);
              requireThat(v.digest===x.digest,"上游已变化，请重新审查");
              return v.patch;
            });
            let cwd=b.cwd;
            if(b.base && (item.files.length || sources.length)){
              item.inputBase=inputCommit(b,parts,dir);
            }
            const mode=item.files.length?"acceptEdits":"read-only";
            requireThat(!store.enforcePermissionCeiling(mode).downgraded,"权限上限不足");
            item.job="cb_"+randomBytes(8).toString("hex");
            persist(); // Missing job after a crash is uncertain, never silently dispatched twice.
            startJob({reservedId:item.job,batchId:b.id,batchDeadline:b.deadline,pinnedBase:item.inputBase,
              worktree:!!item.inputBase,cwd,agent_name:item.role,title:b.id+" / "+item.role,
              prompt:item.prompt+(item.files.length?"\n只修改以下文件，不要提交："+JSON.stringify(item.files):""),
              enable_board:true,max_turns:30},sid,mode,item.model);
            slots--;
          }catch(e){item.block=e.message;persist()}
        }
      }else if(op==="accept"){
        requireThat(t && !t.accepted && !t.block && job(t)?.whipCount===(t.turn??0) && job(t)?.status==="completed" && a.note,"需已完成的角色和验收证据");
        const j=job(t);
        if(!t.files.length && t.inputBase)clean(j.cwd,t.inputBase);
        if(t.files.length)t.digest=artifact(b,j,t,dir).digest;
        if(t.review_of){
          const writer=task(t.review_of);
          requireThat(artifact(b,job(writer),writer,dir).digest===writer.digest,"复审期间交付已变化");
        }
        t.accepted=a.note;persist();
      }else if(op==="rework"){
        const j=t&&job(t);
        requireThat(j && j.model===t.model && !store.enforcePermissionCeiling(j.permissionMode).downgraded && j.whipCount===(t.turn??0) && j.status!=="running" && j.whipCount<b.retries && a.note && running<b.parallel,"无法返工或预算已耗尽");
        requireThat(!b.tasks.some(x=>x.depends.includes(t.role)&&x.job&&x.review_of!==t.role),"下游已开始，请先核查依赖");
        const reviewers=b.tasks.filter(x=>x.review_of===t.role && x.job);
        requireThat(reviewers.every(x=>job(x)?.status!=="running"&&!b.tasks.some(y=>y.depends.includes(x.role)&&y.job)),"复审或下游已开始");
        if(!t.files.length && t.inputBase)clean(j.cwd,t.inputBase);
        requireThat(!t.files.length || (j.worktreePath && j.cwd===j.worktreePath && j.worktreeBase===t.inputBase && baseline(j.cwd)===t.inputBase),"写入工作树不可用");
        for(const x of reviewers){delete x.accepted;delete x.job;delete x.turn;delete x.block}
        t.turn=j.whipCount+1;delete t.accepted;delete t.digest;delete t.block;
        persist();
        const r=startWhip({batchId:b.id,job_id:j.jobId,prompt:a.note,permission_mode:j.permissionMode,max_turns:30},sid,j.reasoningEffort,j.contextWindow,j.model);
        if(r.isError){t.block=r.content[0].text;persist()}
      }else{
        requireThat(b.tasks.every(x=>x.accepted),"仍有未验收任务");
        if(op==="integrate"){
          requireThat(b.base && !running && !store.enforcePermissionCeiling("acceptEdits").downgraded,"需要写入权限及 Git 基准");
          const parts=b.tasks.filter(x=>x.files.length).map(x=>{
            const v=artifact(b,job(x),x,dir);
            requireThat(v.digest===x.digest,"验收后工作树已变化");
            return v.patch;
          });
          store.updateJobs(all=>{
            requireThat(!findDirectWriteConflict(all,{cwd:b.cwd,permissionMode:"acceptEdits"}),"目标目录仍有写入任务");
            integrate(b,parts,dir,persist);persist();
          });
        }else if(op==="finish"){
          requireThat(a.note && (!b.base||b.phase==="testing"),"先完成本地集成与测试并提供证据");
          verifyDelivery(b);b.verification=a.note;b.phase="finished";persist();release(b);
        }
      }
      return snapshot();
    });
  }
  function register(server){
    server.registerTool("app_stop_batch",{title:"停止批次",inputSchema:{session_id:SESSION_ID_SCHEMA,batch_id:name},
      _meta:{ui:{visibility:["app"]}}},async (a,e)=>{
        await handle({...a,action:"cancel"},e);
        return {content:[{type:"text",text:"停止请求已提交"}]};
    });
    server.registerTool("codebuddy_batch",{
      title:"CodeBuddy 团队调度",description:"Only for explicitly authorized CodeBuddy work. Create one ordered team per session, then advance ready roles. Read status, inspect outputs, accept each with evidence or rework. Integrate reviewed Git patches into a clean local repo, run tests, then finish. Cancel stops the team. Never auto-approve.",
      inputSchema:schema
    },async(a,e)=>{
      const data=await handle(a,e);
      return {content:[{type:"text",text:JSON.stringify(data)}],structuredContent:data};
    });
  }
  return {register,panel};
}
