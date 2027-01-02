import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {team} from "./team.mjs";
const writer={role:"A",prompt:"WRITE_UNTRACKED",files:["tracked.txt","brand-new-file.txt"]};
const review={role:"B",review_of:"A",prompt:"CHECK_DELIVERY"};
test("resume, duplicate trigger, review accepted snapshot, rework and protect user edits",async t=>{
  let h=await team();
  t.after(()=>h.client.close());
  const initial=await h.create([writer,review]);
  await h.step("advance",initial);
  await h.client.close();
  h=await team(h.dir);
  await assert.rejects(h.step("advance",initial));
  let b=await h.wait();
  assert.equal(b.tasks[0].state,"review",JSON.stringify(b));
  assert.equal(b.tasks[1].state,"waiting");
  assert.ok(!fs.existsSync(path.join(h.cwd,"brand-new-file.txt")));
  b=await h.step("accept",b,"A");
  await h.step("advance",b);
  b=await h.wait();
  assert.equal(b.tasks[1].state,"review",JSON.stringify(b));
  assert.notEqual(b.tasks[1].cwd,b.tasks[0].cwd);
  assert.ok(fs.existsSync(path.join(b.tasks[1].cwd,"brand-new-file.txt")));
  const previous=b.tasks[1].job;
  await h.step("rework",b,"A","WRITE_UNTRACKED");
  b=await h.wait();
  assert.equal(b.tasks[0].turn,1,JSON.stringify(b));
  assert.equal(b.tasks[1].job,undefined);
  b=await h.step("accept",b,"A");
  await h.step("advance",b);
  b=await h.wait();
  assert.notEqual(b.tasks[1].job,previous);
  b=await h.step("accept",b,"B");
  fs.writeFileSync(path.join(h.cwd,"tracked.txt"),"user");
  await assert.rejects(h.step("integrate",b),/基准|变化/);
  assert.equal(fs.readFileSync(path.join(h.cwd,"tracked.txt"),"utf8"),"user");
  assert.equal((await h.call("cancel")).phase,"cancelled");
});
test("one failure blocks descendants only",async t=>{
  const h=await team();t.after(()=>h.client.close());
  const b=await h.create([{role:"bad",prompt:"MOCK_FAIL"},{role:"next",prompt:"dependent",depends:["bad"]},{role:"ok",prompt:"ok"}]);
  await h.step("advance",b);
  const s=await h.wait();
  assert.deepEqual(s.tasks.map(x=>x.state),["failed","waiting","review"]);
  await h.call("cancel");
});
test("ten mixed roles integrate four independent trees",async t=>{
  const h=await team();t.after(()=>h.client.close());
  const tasks=Array.from({length:10},(_,i)=>i<4?{role:"w"+i,files:["task"+i+".txt"],prompt:"WRITE_CASE_"+i}:{role:"r"+i,prompt:"read only"});
  let b=await h.create(tasks);
  await h.step("advance",b);
  b=await h.wait();
  assert.equal(new Set(b.tasks.map(x=>x.job)).size,10);
  for(const x of b.tasks){
    assert.equal(x.state,"review",JSON.stringify(x));
    b=await h.step("accept",b,x.role);
  }
  b=await h.step("integrate",b);
  for(let i=0;i<4;i++)assert.equal(fs.readFileSync(path.join(h.cwd,"task"+i+".txt"),"utf8").trim(),"ok");
  assert.equal((await h.step("finish",b)).phase,"finished");
});
test("cancel stops an active runner and prevents dependent dispatch",async t=>{
  const h=await team();t.after(()=>h.client.close());
  let b=await h.create([{role:"bad",prompt:"HANG_UNTIL_ABORT"},{role:"next",prompt:"dependent",depends:["bad"]}]);
  await h.step("advance",b);
  await new Promise(r=>setTimeout(r,900));
  await h.call("cancel");
  b=await h.wait();
  assert.equal(b.phase,"cancelled");
  assert.equal(b.tasks[1].job,undefined);
});
test("dependent writer sees accepted upstream changes in a separate snapshot",async t=>{
  const h=await team();t.after(()=>h.client.close());
  let b=await h.create([{role:"a",prompt:"WRITE_CASE_0",files:["task0.txt"]},
    {role:"b",depends:["a"],prompt:"CHECK_TASK0 WRITE_CASE_1",files:["task1.txt"]}]);
  for(const role of ["a","b"]){
    await h.step("advance",b);
    b=await h.wait();
    b=await h.step("accept",b,role);
  }
  assert.notEqual(b.tasks[0].cwd,b.tasks[1].cwd);
  assert.ok(fs.existsSync(path.join(b.tasks[1].cwd,"task0.txt")));
  await assert.rejects(h.step("rework",b,"a"));
  b=await h.step("integrate",b);
  assert.ok(fs.existsSync(path.join(h.cwd,"task1.txt")));
  await h.step("finish",b);
});
