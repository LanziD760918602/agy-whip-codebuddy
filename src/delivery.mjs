import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitEnvironment } from "./git-workspace.mjs";

function git(cwd, args, input, extra={}) {
  return execFileSync("git",["-c","core.fsmonitor=false",...args],{
    cwd, windowsHide:true, stdio:"pipe", timeout:30000, maxBuffer:32*1024*1024,
    input, env:{...gitEnvironment(),GIT_OPTIONAL_LOCKS:"0",...extra}
  });
}
function text(cwd,args) {return git(cwd,args).toString().trim();}
export function baseline(cwd) {
  if (text(cwd,["rev-parse","--show-prefix"])) throw Error("写入批次须选择仓库根目录");
  const base=text(cwd,["rev-parse","--verify","HEAD^{commit}"]);
  if (!/^[a-f0-9]{40,64}$/.test(base)) throw Error("无可用基准");
  return base;
}
export function clean(cwd,base) {
  if (baseline(cwd)!==base || git(cwd,["status","--porcelain","-z","--untracked-files=all"]).length)
    throw Error("基准或用户工作区已变化，保留现场，禁止自动覆盖");
}

// Stage only in a disposable index. The worker's real index is left intact.
export function artifact(batch, job, task, dir) {
  const cwd=job.worktreePath, base=task.inputBase||batch.base;
  if (!cwd || cwd!==job.cwd || job.worktreeBase!==base ||
      fs.realpathSync(job.originRepoRoot)!==batch.cwd || baseline(cwd)!==base)
    throw Error("工作树基准已变或工作树丢失，需人工复核");
  const index=path.join(dir,randomUUID()+".index");
  const run=(...args)=>git(cwd,args,undefined,{GIT_INDEX_FILE:index});
  try {
    run("read-tree",base);
    run("add","-A","--",".");
    const args=["diff","--cached","--no-ext-diff","--no-textconv","--no-renames",base];
    const files=run(...args,"--name-only","-z").toString().split("\0").filter(Boolean);
    if (!files.length || files.some(file=>!task.files.includes(file)))
      throw Error("没有有效改动或超出声明的文件范围：" + files.join(", "));
    const patch=run(...args,"--binary","--full-index");
    if (/^(?:new file mode|new mode|old mode|deleted file mode) (?:120000|160000)/m.test(patch.toString()))
      throw Error("符号链接或子模块改动须人工集成");
    return {patch,digest:createHash("sha256").update(patch).digest("hex"),files};
  } finally {
    try { fs.unlinkSync(index); } catch(e) { if(e.code!=="ENOENT") throw e; }
  }
}
export function integrate(batch, parts, dir, persist) {
  clean(batch.cwd,batch.base);
  const patch=Buffer.concat(parts);
  git(batch.cwd,["apply","--check","--whitespace=nowarn","-"],patch);
  const backup=path.join(dir,randomUUID()+".patch");
  fs.writeFileSync(backup,patch,{flag:"wx",mode:0o600});
  batch.patch=backup;
  batch.phase="check-integration";
  persist(); // If the host dies here, never replay a possibly applied patch.
  clean(batch.cwd,batch.base);
  git(batch.cwd,["apply","--whitespace=nowarn","-"],patch);
  batch.phase="testing";
}
export function verifyDelivery(batch) {
  if (!batch.patch) return;
  if (baseline(batch.cwd)!==batch.base) throw Error("目标版本已变");
  git(batch.cwd,["apply","--reverse","--check","-"],fs.readFileSync(batch.patch));
}

// Materialize accepted upstream patches without moving a branch or the user's index.
export function inputCommit(batch,parts,dir) {
  if(!parts.length)return batch.base;
  const index=path.join(dir,randomUUID()+".index");
  const env={GIT_INDEX_FILE:index,GIT_AUTHOR_NAME:"Overseer",GIT_AUTHOR_EMAIL:"team@example.invalid",
    GIT_COMMITTER_NAME:"Overseer",GIT_COMMITTER_EMAIL:"team@example.invalid"};
  const run=(args,input)=>git(batch.cwd,args,input,env).toString().trim();
  try{
    run(["read-tree",batch.base]);
    run(["apply","--cached","--whitespace=nowarn","-"],Buffer.concat(parts));
    const tree=run(["write-tree"]);
    return run(["commit-tree",tree,"-p",batch.base,"-m","Local team input snapshot"]);
  }finally{if(fs.existsSync(index))fs.unlinkSync(index)}
}
