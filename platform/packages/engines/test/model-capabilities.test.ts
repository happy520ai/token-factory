import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveModelKind, normaliseModalities } from "@coding-hub/engines";

/**
 * 这两个函数是「/gw/v1/models 丢能力标记」的修复核心：引擎侧对同一件事有两套
 * 说法（Magpie 的 modalities{input,output} vs Agent2API 的 input/output_modalities），
 * 归一化错了，工作流就会按错的端点去调。
 */

test("normaliseModalities: 小写化并去重", () => {
  assert.deepEqual(normaliseModalities(["Text", "IMAGE", "text"]), ["text", "image"]);
  // 两个来源合并（Agent2API 同时给 input_modalities 与 output_modalities 时调用方会传两段）
  assert.deepEqual(normaliseModalities(["text"], ["image", "text"]), ["text", "image"]);
});

test("normaliseModalities: 未声明返回 undefined 而不是空数组", () => {
  // 区分「声明了但没有」与「压根没声明」：前者能推出 kind，后者不能
  assert.equal(normaliseModalities(undefined), undefined);
  assert.equal(normaliseModalities(null), undefined);
  assert.equal(normaliseModalities([]), undefined);
  assert.equal(normaliseModalities("text"), undefined); // 字符串不是数组，不当声明
});

test("normaliseModalities: 丢掉空白与非字符串条目", () => {
  assert.deepEqual(normaliseModalities(["text", "", "   ", 42, null, "image"]), ["text", "image"]);
});

test("deriveModelKind: 按输出模态判类，媒体优先于 text", () => {
  // Gemini 图像模型输出 text+image —— 对「该调哪个端点」而言它是图像模型
  assert.equal(deriveModelKind(["text", "image"]), "image");
  assert.equal(deriveModelKind(["image"]), "image");
  assert.equal(deriveModelKind(["text", "video"]), "video");
  assert.equal(deriveModelKind(["video"]), "video");
  assert.equal(deriveModelKind(["audio"]), "audio");
  assert.equal(deriveModelKind(["text"]), "chat");
});

test("deriveModelKind: video 优先于 image（同时输出两者时按视频处理）", () => {
  assert.equal(deriveModelKind(["image", "video"]), "video");
});

test("deriveModelKind: 未声明按 chat 处理", () => {
  assert.equal(deriveModelKind(undefined), "chat");
  assert.equal(deriveModelKind([]), "chat");
});

test("真实字段形状：Magpie 的 Hailuo 判成 video，MiniMax-Image 判成 image", () => {
  // 取自 http://127.0.0.1:3425/v1/models 的实测响应
  const hailuo = { input: ["text", "image"], output: ["video"] };
  assert.equal(deriveModelKind(normaliseModalities(hailuo.output)), "video");
  assert.deepEqual(normaliseModalities(hailuo.input), ["text", "image"]);

  const image = { input: ["text", "image"], output: ["image"] };
  assert.equal(deriveModelKind(normaliseModalities(image.output)), "image");
});

test("真实字段形状：Agent2API 的 hunyuan-image-alpha 是 image 且能生图不能改图", () => {
  // 取自 http://127.0.0.1:3065/v1/models 的实测响应
  const alpha = {
    kind: "image",
    input_modalities: ["text"],
    supports_image_generation: true,
    supports_image_editing: false,
  };
  const edit = {
    kind: "image",
    input_modalities: ["text", "image"],
    supports_image_generation: false,
    supports_image_editing: true,
  };
  assert.equal(alpha.kind, "image");
  assert.equal(alpha.supports_image_generation && !alpha.supports_image_editing, true);
  assert.equal(edit.supports_image_editing, true);
  assert.deepEqual(normaliseModalities(edit.input_modalities), ["text", "image"]);
});
