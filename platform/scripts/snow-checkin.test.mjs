import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { SecretBox } from "../packages/core/src/crypto.ts";
import { SnowCheckinManaged } from "../apps/server/src/snow-checkin-managed.ts";

const script = fileURLToPath(new URL("./snow-checkin.mjs", import.meta.url));
const box = new SecretBox("0123456789abcdef".repeat(4));

function todayInShanghai() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}
function status(checkedIn) {
  return { body: { success: true, data: { enabled: true, stats: { checked_in_today: checkedIn, records: [] } } } };
}

async function fixture(t, handler, { credentials = [{ userId: 105, label: "account-one", accessToken: "test-token" }], useDatabase = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "snow-checkin-test-"));
  const configPath = useDatabase ? join(directory, "platform.db") : join(directory, "accounts.json");
  const logPath = join(directory, "checkin.log");
  let database;
  let databaseManager;
  if (useDatabase) {
    database = new DatabaseSync(configPath);
    database.exec("CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    writeFileSync(join(directory, "master.key"), `${"0123456789abcdef".repeat(4)}\n`);
    const store = {
      kvGet(key) { return database.prepare("SELECT value FROM kv WHERE key=?").get(key)?.value ?? null; },
      kvSet(key, value) { database.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value); },
      kvDelete(key) { database.prepare("DELETE FROM kv WHERE key=?").run(key); },
      kvGetJson(key, fallback) { const raw=this.kvGet(key); try{return raw?JSON.parse(raw):fallback;}catch{return fallback;} },
      kvSetJson(key, value) { this.kvSet(key,JSON.stringify(value)); },
    };
    databaseManager = new SnowCheckinManaged(store, box, join(directory,"snow-checkin.lock"));
    for (const account of credentials) databaseManager.add({ ...account, providerId:"custom-snow", engineAccountId:`engine-${account.userId}` });
  } else {
    writeFileSync(configPath, JSON.stringify({ baseUrl:"https://snow-router.com", accounts:credentials }));
  }
  const requests=[];
  const server=createServer(async(request,response)=>{
    requests.push({path:request.url,method:request.method,authorization:request.headers.authorization,user:request.headers["new-api-user"]});
    try { const result=await handler(request,requests); response.writeHead(result.status??200,{"content-type":"application/json",...result.headers}); response.end(result.text??JSON.stringify(result.body??{})); }
    catch(error){response.writeHead(500,{"content-type":"application/json"});response.end(JSON.stringify({test_error:error.message}));}
  });
  await new Promise((resolve)=>server.listen(0,"127.0.0.1",resolve));
  const testConfig={baseUrl:`http://127.0.0.1:${server.address().port}`,accounts:credentials};
  t.after(async()=>{await new Promise((resolve)=>server.close(resolve));database?.close();rmSync(directory,{recursive:true,force:true});});
  return {
    configPath,directory,requests,databaseManager,
    log(){return existsSync(logPath)?readFileSync(logPath,"utf8"):"";},
    serverUrl: () => `http://127.0.0.1:${server.address().port}`,
    run(args=[]){return new Promise((resolve,reject)=>{const child=spawn(process.execPath,[script,...args],{env:{...process.env,...(useDatabase?{PLATFORM_DATA_DIR:directory,SNOW_CHECKIN_TEST_BASE_URL:`http://127.0.0.1:${server.address().port}`}:{SNOW_CHECKIN_TEST_CONFIG:JSON.stringify(testConfig)}),SNOW_CHECKIN_LOG:logPath,SNOW_CHECKIN_REQUEST_INTERVAL_MS:"0",SNOW_CHECKIN_VERIFY_ATTEMPTS:"3",SNOW_CHECKIN_VERIFY_DELAY_MS:"0"}});let output="";child.stdout.on("data",x=>output+=x);child.stderr.on("data",x=>output+=x);child.once("error",reject);child.once("close",code=>resolve({code,output}));});},
  };
}

test("already checked-in status never submits a second claim",async(t)=>{
 const f=await fixture(t,()=>status(true));const r=await f.run();
 assert.equal(r.code,0,r.output);assert.match(r.output,/account-one.*already checked in/);
 assert.equal(f.requests.length,1);assert.equal(f.requests[0].authorization,"Bearer test-token");assert.equal(f.requests[0].user,"105");
 assert.equal(f.requests[0].path,`/api/user/checkin?month=${todayInShanghai().slice(0,7)}`);
 assert.doesNotMatch(r.output+f.log(),/test-token/);assert.equal(existsSync(`${f.configPath}.lock`),false);
});

test("legacy single-account fixture gets normalized without replacing its token",async(t)=>{
 const f=await fixture(t,()=>status(true));
 const result=await f.run();assert.equal(result.code,0,result.output);
 assert.equal(f.requests[0].authorization,"Bearer test-token");
});

test("an unclaimed day submits once and verifies completion",async(t)=>{
 let claimed=false;const f=await fixture(t,request=>{if(request.method==="GET")return status(claimed);claimed=true;return{body:{success:true}};});
 const r=await f.run();assert.equal(r.code,0,r.output);assert.match(r.output,/submitted and verified/);
 assert.deepEqual(f.requests.map(x=>x.method),["GET","POST","GET"]);
 assert.doesNotMatch(r.output+f.log(),/test-token/);
});

test("per-account failures are isolated",async(t)=>{
 const f=await fixture(t,request=>request.headers["new-api-user"]==="106"?{status:401,body:{success:false}}:status(true),{credentials:[{userId:105,label:"primary",accessToken:"first-token"},{userId:106,label:"secondary",accessToken:"second-token"}]});
 const r=await f.run();assert.equal(r.code,1);assert.match(r.output,/primary.*already checked in/);assert.match(r.output,/secondary.*HTTP 401/);
 assert.match(r.output,/total=2 processed=2 ok=1 failed=1/);assert.deepEqual(f.requests.map(x=>x.user),["105","106"]);
 assert.doesNotMatch(r.output+f.log(),/first-token|second-token/);
});

test("status-only never submits",async(t)=>{const f=await fixture(t,()=>status(false));const r=await f.run(["--status"]);assert.equal(r.code,0);assert.match(r.output,/not checked in/);assert.deepEqual(f.requests.map(x=>x.method),["GET"]);});

test("today record fallback and explicit false behavior are respected",async(t)=>{
 const f=await fixture(t,()=>({body:{success:true,data:{enabled:true,stats:{records:[{checkin_date:todayInShanghai()}]}}}}));const r=await f.run();assert.equal(r.code,0);assert.equal(f.requests.length,1);
 const g=await fixture(t,()=>({body:{success:true,data:{enabled:true,stats:{checked_in_today:false,records:[{checkin_date:todayInShanghai()}]}}}}));const s=await g.run(["--status"]);assert.match(s.output,/not checked in/);
});

test("duplicate IDs are rejected before any request",async(t)=>{
 const f=await fixture(t,()=>status(true),{credentials:[{userId:105,label:"a",accessToken:"a"},{userId:105,label:"b",accessToken:"b"}]});
 const r=await f.run();assert.equal(r.code,1);assert.match(r.output,/duplicated/);assert.equal(f.requests.length,0);assert.doesNotMatch(r.output,/\ba\b|\bb\b/);
});

test("rate limit stops without retrying the affected account",async(t)=>{
 const f=await fixture(t,()=>({status:429,text:"sensitive"}),{credentials:[{userId:105,label:"first",accessToken:"a"},{userId:106,label:"second",accessToken:"b"}]});
 const r=await f.run();assert.equal(r.code,1);assert.equal(f.requests.length,1);assert.match(r.output,/rate-limited/);assert.doesNotMatch(r.output+f.log(),/sensitive|Bearer/);
});

test("SYSTEM runner decrypts Hub SQLite records and persists status only",async(t)=>{
 const f=await fixture(t,()=>status(true),{credentials:[{userId:105,label:"hub-account",accessToken:"hub-secret"}],useDatabase:true});
 const r=await f.run();assert.equal(r.code,0,r.output);assert.match(r.output,/hub-account.*already checked in/);
 assert.equal(f.databaseManager.list()[0].checkedInToday,true);assert.equal(f.databaseManager.list()[0].lastError,null);
 const raw=f.databaseManager.credentials();assert.equal(raw[0].accessToken,"hub-secret");assert.doesNotMatch(f.databaseManager.store.kvGet("snow_checkin_accounts"),/hub-secret/);
});

test("encrypted DB account list with incomplete fields is rejected",async(t)=>{
 const f=await fixture(t,()=>status(true),{credentials:[{userId:105,label:"x",accessToken:"token"}],useDatabase:true});
 f.databaseManager.store.kvSet("snow_checkin_accounts","not-an-envelope");
 const r=await f.run();assert.equal(r.code,1);assert.match(r.output,/could not decrypt/);assert.doesNotMatch(r.output,/token/);
});

test("active scheduler lock blocks the management runner",async(t)=>{
 const f=await fixture(t,()=>status(true),{useDatabase:true});writeFileSync(join(f.directory,"snow-checkin.lock"),JSON.stringify({pid:process.pid}));
 const r=await f.run();assert.equal(r.code,1);assert.match(r.output,/already running/);assert.equal(f.requests.length,0);
});
