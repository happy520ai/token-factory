import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "@coding-hub/core";
import { parseMultipart } from "../src/voice-gateway.js";
import {
  acceptForFormat,
  elevenlabsSpeechRequest,
  elevenOutputFormat,
  ELEVENLABS_DEFAULT_VOICE,
  formatFromContentType,
  maskKey,
  resolveVoiceModel,
  VOICE_PROTOCOLS,
} from "../src/voice.js";
import { toPcm16 } from "../src/voice-stt.js";

test("acceptForFormat: OpenAI 格式映射到 Rime Accept，不支持的回落 MP3", () => {
  assert.equal(acceptForFormat("mp3"), "audio/mpeg");
  assert.equal(acceptForFormat("pcmp3"), "audio/mpeg");
  assert.equal(acceptForFormat("wav"), "audio/wav");
  assert.equal(acceptForFormat("opus"), "audio/webm;codecs=opus");
  assert.equal(acceptForFormat("pcm"), "audio/L16");
  // aac / flac 上游没有通道，回落到最稳的 MP3 而不是让请求 400
  assert.equal(acceptForFormat("aac"), "audio/mpeg");
  assert.equal(acceptForFormat("flac"), "audio/mpeg");
  assert.equal(acceptForFormat(undefined), "audio/mpeg");
});

test("formatFromContentType: 上游 content-type 归一出 OpenAI 的 response_format", () => {
  assert.equal(formatFromContentType("audio/mpeg"), "mp3");
  assert.equal(formatFromContentType("audio/wav"), "wav");
  assert.equal(formatFromContentType("audio/webm;codecs=opus"), "opus");
  assert.equal(formatFromContentType("audio/L16"), "pcm");
  assert.equal(formatFromContentType(null), "mp3");
});

test("maskKey: 掩码是纯 ASCII（它还会被放进响应头）", () => {
  const masked = maskKey("rpUHUsr8t0CGJDzllEmVD7FdB6FqaL1_lMZtjN3pCHo");
  assert.equal(masked, "rpUH...pCHo");
  assert.ok(!/[^\x00-\x7F]/.test(masked), `掩码含非 ASCII 字符：${masked}`);
  assert.equal(maskKey("short"), "****");
});

test("resolveVoiceModel: 只认已注册协议，且要求具体模型名对得上", () => {
  assert.equal(resolveVoiceModel("rime/coda")?.model?.ttsBaseUrl, "https://coda.api.rime.ai/");
  assert.equal(resolveVoiceModel("rime/mistv3")?.protocol.id, "rime");
  // 协议对但模型名错：协议仍识别，model 为 undefined（调用方据此报错）
  assert.equal(resolveVoiceModel("rime/nope")?.model, undefined);
  assert.equal(resolveVoiceModel("openai/whisper-1"), null);
  assert.equal(resolveVoiceModel(""), null);
  assert.equal(resolveVoiceModel(undefined), null);
});

test("VOICE_PROTOCOLS: 文本上限与语言清单和实测一致", () => {
  const rime = VOICE_PROTOCOLS.rime;
  assert.ok(rime?.sttBaseUrl?.startsWith("wss://"));
  assert.deepEqual(rime?.sttLanguages, ["en", "es"]);
  for (const model of rime?.models ?? []) {
    assert.equal(model.maxChars, 1000);
    assert.ok(model.languages.length > 0);
  }
  // Rime 没有中文语音（实测上游报 Unsupported language 'zh'），目录里不该有
  const languages = rime?.models.flatMap((model) => model.languages) ?? [];
  assert.ok(!languages.some((tag) => ["zh", "cmn", "zho", "yue"].includes(tag)));
});

test("elevenlabs 协议：注册表与模型解析（补 Rime 缺的中文）", () => {
  const el = VOICE_PROTOCOLS.elevenlabs;
  assert.equal(el?.kind, "elevenlabs");
  assert.ok(el?.models.length >= 3);
  for (const model of el?.models ?? []) {
    assert.ok(model.upstreamId?.startsWith("eleven_"), `缺 upstreamId：${model.id}`);
    assert.ok(model.languages.includes("zh"), `${model.id} 必须支持中文`);
    assert.ok(model.ttsBaseUrl.endsWith("/text-to-speech/"));
  }
  const resolved = resolveVoiceModel("elevenlabs/v3");
  assert.equal(resolved?.protocol.id, "elevenlabs");
  assert.equal(resolved?.model?.upstreamId, "eleven_v3");
  assert.equal(resolveVoiceModel("elevenlabs/nope")?.model, undefined);
});

test("elevenOutputFormat: OpenAI 格式映射到 output_format query，不支持的回落 mp3", () => {
  assert.equal(elevenOutputFormat("mp3"), "mp3_44100_128");
  assert.equal(elevenOutputFormat("pcmp3"), "mp3_44100_128");
  assert.equal(elevenOutputFormat("pcm"), "pcm_24000");
  // wav / opus 上游没有通道，回落 MP3 而不是让请求 422
  assert.equal(elevenOutputFormat("wav"), "mp3_44100_128");
  assert.equal(elevenOutputFormat("opus"), "mp3_44100_128");
  assert.equal(elevenOutputFormat(undefined), "mp3_44100_128");
});

test("elevenlabsSpeechRequest: voice_id 走路径、model_id 走 body、speed 夹到 0.7–1.2", () => {
  const spec = resolveVoiceModel("elevenlabs/flash-v2.5")!.model!;
  const plain = elevenlabsSpeechRequest(spec, { model: spec.id, input: "你好，世界" });
  // 默认音色兜底 + output_format 在 query
  assert.ok(plain.url.includes(`/${ELEVENLABS_DEFAULT_VOICE}?output_format=mp3_44100_128`));
  const body = JSON.parse(plain.body) as { text: string; model_id: string; voice_settings?: unknown };
  assert.equal(body.text, "你好，世界");
  assert.equal(body.model_id, "eleven_flash_v2_5");
  assert.equal(body.voice_settings, undefined);

  const custom = elevenlabsSpeechRequest(spec, {
    model: spec.id,
    input: " hi ",
    voice: "pNInz6obpgDQGcFmaJgB",
    speed: 3,
    format: "pcm",
  });
  assert.ok(custom.url.includes("/pNInz6obpgDQGcFmaJgB?output_format=pcm_24000"));
  const customBody = JSON.parse(custom.body) as { text: string; voice_settings?: { speed: number } };
  assert.equal(customBody.text, " hi ", "trim 是 synthesize 的职责，构造器不越权");
  assert.equal(customBody.voice_settings?.speed, 1.2);
});

test("parseMultipart: 解出字段与二进制文件，且文件字节不被截断", () => {
  const boundary = "----testboundary";
  const audio = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04]);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\n`),
    Buffer.from('Content-Disposition: form-data; name="model"\r\n\r\n'),
    Buffer.from("rime/mistv3"),
    Buffer.from(`\r\n--${boundary}\r\n`),
    Buffer.from('Content-Disposition: form-data; name="file"; filename="a.mp3"\r\n'),
    Buffer.from("Content-Type: audio/mpeg\r\n\r\n"),
    audio,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const form = parseMultipart(body, `multipart/form-data; boundary=${boundary}`);
  assert.ok(form);
  assert.equal(form.fields.model, "rime/mistv3");
  assert.equal(form.files.length, 1);
  assert.equal(form.files[0].field, "file");
  assert.equal(form.files[0].filename, "a.mp3");
  assert.deepEqual([...form.files[0].data], [...audio]);
});

test("parseMultipart: 没有 boundary 时返回 null", () => {
  assert.equal(parseMultipart(Buffer.from("x"), "multipart/form-data"), null);
});

test("voice key pool: 落库、轮换排序、失败计数与删除", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-voice-test-"));
  const store = new Store(join(dir, "platform.db"));
  try {
    const provider = store.createVoiceProvider({ name: "Rime", protocol: "rime" });
    assert.ok(provider.id.startsWith("voice_"));
    // 同名同协议重复创建返回既有记录，不产生第二个分组
    assert.equal(store.createVoiceProvider({ name: "Rime", protocol: "rime" }).id, provider.id);

    const keys = ["key-one", "key-two", "key-three"].map((value, index) =>
      store.addVoiceKey({ providerId: provider.id, label: `#${index + 1}`, masked: maskKey(value), envelope: `env:${value}` }),
    );
    assert.equal(store.listVoiceKeys(provider.id).length, 3);
    assert.equal(store.pickVoiceKey(provider.id)?.id, keys[0].id);

    // 成功调用一次后，下一把顶上来
    store.noteVoiceKeyUse(keys[0].id, true);
    assert.equal(store.pickVoiceKey(provider.id)?.id, keys[1].id);

    // 失败也计入 uses，持续失败的 key 会沉底
    store.noteVoiceKeyUse(keys[1].id, false);
    store.noteVoiceKeyUse(keys[1].id, false);
    assert.equal(store.pickVoiceKey(provider.id)?.id, keys[2].id);
    const failed = store.listVoiceKeys(provider.id).find((key) => key.id === keys[1].id);
    assert.equal(failed?.failures, 2);
    assert.ok(failed?.lastFailureAt != null);

    // 停用后不再参与轮换
    store.setVoiceKeyEnabled(keys[2].id, false);
    assert.equal(store.pickVoiceKey(provider.id)?.id, keys[0].id);

    store.removeVoiceKey(keys[0].id);
    assert.equal(store.listVoiceKeys(provider.id).length, 2);

    // 删除提供商级联删密钥
    store.removeVoiceProvider(provider.id);
    assert.equal(store.listVoiceKeys(provider.id).length, 0);
    assert.equal(store.getVoiceProvider(provider.id), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toPcm16: 把 WAV 转成 16 kHz 单声道 PCM16（需要 ffmpeg）", async () => {
  // 1 秒 44.1 kHz 单声道 16 bit WAV
  const samples = Buffer.alloc(44100 * 2, 0);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(44100, 24);
  header.writeUInt32LE(44100 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.length, 40);
  const pcm = await toPcm16(Buffer.concat([header, samples]));
  // 1 秒 16 kHz 16 bit 单声道 = 32000 字节
  assert.equal(pcm.length, 32000);
});
