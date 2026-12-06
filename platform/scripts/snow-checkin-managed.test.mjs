import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretBox } from "@coding-hub/core";
import { SnowCheckinManaged } from "../apps/server/src/snow-checkin-managed.ts";
import { readAccountsFromDatabase, writeAccountStatuses } from "./snow-checkin-storage.mjs";

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),"snow-managed-")),db=new DatabaseSync(join(dir,"platform.db"));
  db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
  const store={
    kvGet(key){return db.prepare("SELECT value FROM kv WHERE key=?").get(key)?.value??null},
    kvSet(key,value){db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key,value)},
    kvDelete(key){db.prepare("DELETE FROM kv WHERE key=?").run(key)},
  };
  const box=new SecretBox("abcdef0123456789".repeat(4));
  return{dir,dbPath:join(dir,"platform.db"),key:join(dir,"master.key"),box,store,manager:new SnowCheckinManaged(store,box,join(dir,"snow-checkin.lock"),()=>Date.parse("2026-12-02T02:00:00Z"))};
}

test("Snow check-in credentials stay encrypted and never appear in public account records",t=>{
 const f=fixture(t);
 f.manager.add({userId:105,label:"first",accessToken:"private-token-a",providerId:"custom-snow",engineAccountId:"engine-a"});
 f.manager.add({userId:106,label:"second",accessToken:"private-token-b",providerId:"custom-snow",engineAccountId:"engine-b"});
 const blob=f.store.kvGet("snow_checkin_accounts");
 assert.doesNotMatch(blob,/private-token-a|private-token-b/);
 assert.deepEqual(f.manager.credentials().map(x=>[x.userId,x.accessToken]),[[105,"private-token-a"],[106,"private-token-b"]]);
 assert.equal(JSON.stringify(f.manager.list()).includes("private-token"),false);
});

test("legacy unlinked identity can link only when its token remains unchanged",t=>{
 const f=fixture(t);
 f.manager.add({userId:105,label:"legacy",accessToken:"original-token",providerId:"unlinked",engineAccountId:"unlinked"});
 assert.throws(()=>f.manager.add({userId:105,label:"legacy",accessToken:"different-token",providerId:"custom-snow",engineAccountId:"engine-a",allowExistingUnlinked:true}),/refusing to replace/);
 const linked=f.manager.add({userId:105,label:"legacy",accessToken:"original-token",providerId:"custom-snow",engineAccountId:"engine-a",allowExistingUnlinked:true});
 assert.equal(linked.engineAccountId,"engine-a");
 assert.equal(f.manager.credentials()[0].accessToken,"original-token");
});

test("duplicate user IDs and removing the final identity are rejected",t=>{
 const f=fixture(t);
 f.manager.add({userId:105,label:"one",accessToken:"one",providerId:"custom-snow",engineAccountId:"a"});
 assert.throws(()=>f.manager.add({userId:105,label:"duplicate",accessToken:"two",providerId:"custom-snow",engineAccountId:"b"}),/already managed/);
 assert.throws(()=>f.manager.remove(105),/last Snow/);
});

test("legacy plaintext migrates to Hub ciphertext and is deleted after verification",async t=>{
 const f=fixture(t),keyPath=f.key,token="legacy-secret-token";
 const legacyPath=join(f.dir,"accounts.json");
 writeFileSync(legacyPath,JSON.stringify({baseUrl:"https://snow-router.com",userId:105,accessToken:token}));
 const migrated=await f.manager.migrateLegacyFile(legacyPath,async(userId,accessToken)=>userId===105&&accessToken===token);
 assert.equal(migrated.migrated,1);
 assert.equal(existsSync(legacyPath),false);
 assert.equal(readFileSync(migrated.backupPath,"utf8").includes(token),false);
 assert.equal(f.manager.credentials()[0].accessToken,token);
 assert.equal(f.manager.list()[0].providerId,"unlinked");
 writeFileSync(keyPath,"abcdef0123456789".repeat(4));
 const payload=readAccountsFromDatabase(f.dbPath,keyPath);
 assert.equal(payload.accounts[0].accessToken,token);
 assert.doesNotMatch(f.store.kvGet("snow_checkin_accounts"),/legacy-secret-token/);
});

test("daily runner status updates SQLite state for the management panel",t=>{
 const f=fixture(t);
 f.manager.add({userId:105,label:"one",accessToken:"token",providerId:"custom-snow",engineAccountId:"engine-a"});
 assert.equal(f.manager.list()[0].checkedInToday,false);
 writeFileSync(f.key,`${"abcdef0123456789".repeat(4)}\n`);
 writeAccountStatuses(f.dbPath,f.key,[{userId:105,status:"checked_in",checkinDate:"2026-12-02",checkedAt:123,lastError:null}]);
 assert.equal(f.manager.list()[0].checkedInToday,true);
 assert.equal(f.manager.list()[0].checkedAt,123);
});
