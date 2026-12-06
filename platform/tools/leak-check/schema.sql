-- Compatible with garinasset/leak-check 3.0.0 (MIT).
-- Only initialize a NEW database containing data you are authorized to process.
CREATE TABLE IF NOT EXISTS source (
  id INTEGER PRIMARY KEY,
  source TEXT DEFAULT NULL
);

CREATE TABLE IF NOT EXISTS person (
  id TEXT DEFAULT NULL,
  name TEXT DEFAULT NULL,
  receiver TEXT DEFAULT NULL,
  nickname TEXT DEFAULT NULL,
  phone TEXT DEFAULT NULL,
  address TEXT DEFAULT NULL,
  car TEXT DEFAULT NULL,
  email TEXT DEFAULT NULL,
  qq INTEGER DEFAULT NULL,
  weibo INTEGER DEFAULT NULL,
  contact TEXT DEFAULT NULL,
  company TEXT DEFAULT NULL,
  source_id INTEGER DEFAULT 0,
  FOREIGN KEY (source_id) REFERENCES source(id)
);

CREATE INDEX IF NOT EXISTS person_id_idx ON person(id);
CREATE INDEX IF NOT EXISTS person_phone_idx ON person(phone);
CREATE INDEX IF NOT EXISTS person_email_idx ON person(email);
CREATE INDEX IF NOT EXISTS person_qq_idx ON person(qq);
