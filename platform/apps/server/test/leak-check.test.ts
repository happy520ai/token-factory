import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { detectLeakCheckQuery, LeakCheck, LeakCheckError } from "../src/leak-check.js";

function database(file: string, indexes = true) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE source (id INTEGER PRIMARY KEY, source TEXT);
    CREATE TABLE person (id TEXT, name TEXT, receiver TEXT, nickname TEXT, phone TEXT, address TEXT,
      car TEXT, email TEXT, qq INTEGER, weibo INTEGER, contact TEXT, company TEXT, source_id INTEGER);
    ${indexes ? "CREATE INDEX person_id_idx ON person(id); CREATE INDEX person_phone_idx ON person(phone); CREATE INDEX person_email_idx ON person(email); CREATE INDEX person_qq_idx ON person(qq);" : ""}
    INSERT INTO source VALUES (1, '合成测试来源');
    INSERT INTO person (id,name,receiver,nickname,phone,address,car,email,qq,weibo,contact,company,source_id)
      VALUES ('12345678901234567x','张三','收件人甲','小张','13800138000','北京示例路','示例车辆','test-one@example.invalid',123456,987654321,'联系人','示例公司',1);
    INSERT INTO person (id,name,phone,email,qq,source_id)
      VALUES ('12345678901234567X','李四','13900139000','test-two@example.invalid',654321,1);`);
  return db;
}

test("query detector recognizes strict single identifiers and preserves email punctuation", () => {
  assert.deepEqual(detectLeakCheckQuery(" 138-0013-8000 "), { type: "phone", q: "13800138000" });
  assert.deepEqual(detectLeakCheckQuery("person-name+tag@example.invalid"), { type: "email", q: "person-name+tag@example.invalid" });
  assert.deepEqual(detectLeakCheckQuery("12345678901234567x"), { type: "id", q: "12345678901234567X" });
  assert.deepEqual(detectLeakCheckQuery("0012345"), { type: "qq", q: "12345" });
  for (const value of ["", "张三", "13800138000,13800139000", "a@b", 123456]) {
    assert.throws(() => detectLeakCheckQuery(value), LeakCheckError);
  }
});

test("status never creates an unconfigured database", async () => {
  const directory = mkdtempSync(join(tmpdir(), "leak-check-empty-"));
  try {
    const tool = new LeakCheck({ dataDir: directory });
    assert.deepEqual(await tool.status().then(({ state, ready, configured }) => ({ state, ready, configured })), {
      state: "unconfigured", ready: false, configured: false,
    });
    assert.equal(existsSync(join(directory, "leak-check", "leak-check.db")), false);
    await tool.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("query traverses up to two levels, masks all fields, and does not modify the SQLite database", async () => {
  const directory = mkdtempSync(join(tmpdir(), "leak-check-data-"));
  const file = join(directory, "records.db");
  const db = database(file);
  db.close();
  const original = readFileSync(file);
  try {
    const tool = new LeakCheck({ dataDir: directory, dbPath: file });
    assert.equal((await tool.status()).state, "ready");
    const result = await tool.query("13800138000");
    assert.equal(result.type, "phone");
    assert.equal(result.queryMasked, "13*******00");
    assert.equal(result.recordCount, 2);
    assert.equal(result.matched, true);
    assert.equal(result.truncated, false);
    assert.equal(result.depthReached, 2);
    assert.deepEqual(result.fields.name, ["*三", "*四"]);
    assert.deepEqual(result.fields.phone, ["13*******00"]);
    assert.deepEqual(result.fields.id, ["12********7X", "12********7x"]);
    assert.deepEqual(result.fields.email, ["te***@example.invalid"]);
    assert.deepEqual(result.fields.source, ["合成测试来源"]);
    assert.equal(JSON.stringify(result).includes("13800138000"), false);
    await tool.close();
    assert.deepEqual(readFileSync(file), original);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("exactly 64 records are returned and further matches are flagged as truncated", async () => {
  const directory = mkdtempSync(join(tmpdir(), "leak-check-limit-"));
  const file = join(directory, "records.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE source(id INTEGER PRIMARY KEY,source TEXT); CREATE TABLE person(id TEXT,name TEXT,receiver TEXT,nickname TEXT,phone TEXT,address TEXT,car TEXT,email TEXT,qq INTEGER,weibo INTEGER,contact TEXT,company TEXT,source_id INTEGER); INSERT INTO person(phone) VALUES('13800138000');");
  const insert = db.prepare("INSERT INTO person(phone) VALUES(?)");
  for (let i = 1; i < 70; i += 1) insert.run("13800138000");
  db.close();
  try {
    const tool = new LeakCheck({ dataDir: directory, dbPath: file });
    const result = await tool.query("13800138000");
    assert.equal(result.recordCount, 64);
    assert.equal(result.truncated, true);
    await tool.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
