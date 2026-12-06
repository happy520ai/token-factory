import { useCallback, useEffect, useState } from "react";
import { api, type HordeConfig, type HordeJobSnapshot, type ImageGenResult } from "./api.js";

interface ImageModel {
  id: string;
  name?: string;
  ownedBy?: string;
}

const SIZES = ["1024x1024", "2048x2048"];

/** AI Horde 模型统一 `aihorde/` 前缀（`aihorde/auto` = 自动分配工作者）。 */
export const HORDE_MODEL_PREFIX = "aihorde/";
/** Horde 面板可选尺寸：上游工作者每边不超过 1024，2048 不可用。 */
export const HORDE_SIZES = ["512x512", "768x768", "1024x1024"];
/** Hexide 直连生图统一 `hexide/` 前缀。 */
export const HEXIDE_MODEL_PREFIX = "hexide/";
/**
 * Hexide 上游忽略 size 参数，所有尺寸都返回同一张 1536x1024，
 * 所以面板只给这一个档位，别让用户选一个不生效的尺寸。
 */
export const HEXIDE_SIZES = ["1536x1024"];
/** Horde 是异步队列：每 5 秒轮询一次任务快照。 */
export const HORDE_POLL_INTERVAL_MS = 5000;

export function isHordeModel(modelId: string): boolean {
  return modelId.startsWith(HORDE_MODEL_PREFIX);
}

export function isHexideModel(modelId: string): boolean {
  return modelId.startsWith(HEXIDE_MODEL_PREFIX);
}

export function hordeSizes(): string[] {
  return [...HORDE_SIZES];
}

const sizesForModel = (modelId: string) => {
  if (isHordeModel(modelId)) return HORDE_SIZES;
  if (isHexideModel(modelId)) return HEXIDE_SIZES;
  return SIZES;
};
const jobActive = (snapshot: HordeJobSnapshot | null | undefined) =>
  snapshot?.state === "queued" || snapshot?.state === "processing";

/**
 * 生图面板：填提示词 → 点按钮 → 出图并落盘。
 *
 * 普通模型走同步 `/api/image/generate`；`aihorde/` 前缀的 AI Horde 模型走
 * 异步任务：提交返回 202 任务快照，面板每 5 秒轮询排队位置/预计等待，
 * 支持取消；失败明确提示、不自动重提交；卸载时清理轮询。
 *
 * 图由服务端调网关的图片端点生成并写到 `dataDir/images/`，面板这边只负责
 * 传参、显示预览与落盘路径——所以图不会因为刷新页面就没了。
 *
 * 可用模型是运行时查的（`/api/image/models` 读引擎目录里 kind=image 且
 * 声明能生图的条目，外加已配置密钥的 Horde 条目），不写死模型名。
 */
export default function ImageGenPanel() {
  const [models, setModels] = useState<ImageModel[]>([]);
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [size, setSize] = useState<string>(SIZES[0] ?? "1024x1024");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImageGenResult | null>(null);

  // AI Horde：Key 托管 + 异步任务轮询
  const [hordeConfig, setHordeConfig] = useState<HordeConfig | null>(null);
  const [hordeKey, setHordeKey] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyNote, setKeyNote] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [job, setJob] = useState<HordeJobSnapshot | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  // Hexide 直连生图：Key 托管
  const [hexideConfig, setHexideConfig] = useState<HordeConfig | null>(null);
  const [hexideKey, setHexideKey] = useState("");
  const [hexideKeyBusy, setHexideKeyBusy] = useState(false);
  const [hexideKeyNote, setHexideKeyNote] = useState<string | null>(null);
  const [hexideKeyError, setHexideKeyError] = useState<string | null>(null);

  const loadModels = useCallback(async () => {
    try {
      const payload = await api.imageModels();
      const items = payload?.items ?? [];
      setModels(items);
      setModel((current) => current || items[0]?.id || "");
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  // Horde Key 托管状态只在进面板时拉一次；旧服务端没有该端点时静默跳过。
  useEffect(() => {
    let alive = true;
    api
      .hordeConfig()
      .then((config) => {
        if (alive) setHordeConfig(config);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Hexide Key 托管状态同上：旧服务端没有该端点时静默跳过。
  useEffect(() => {
    let alive = true;
    api
      .hexideConfig()
      .then((config) => {
        if (alive) setHexideConfig(config);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // 切模型家族（Horde ↔ 普通模型）时把尺寸拉回该家族的合法档位。
  useEffect(() => {
    const allowed = sizesForModel(model);
    const fallback = allowed[0];
    if (fallback && !allowed.includes(size)) setSize(fallback);
  }, [model, size]);

  /** 任务快照统一入口：终态在这里收尾（出图 / 报错 / 停 busy）。 */
  const applySnapshot = useCallback((snapshot: HordeJobSnapshot) => {
    setJob(snapshot);
    setPollError(null);
    if (snapshot.state === "completed") {
      if (snapshot.result) setResult(snapshot.result);
      else setError("Horde 任务完成但未返回图片结果");
      setBusy(false);
    } else if (snapshot.state === "failed") {
      setError(snapshot.error || "Horde 任务失败");
      setBusy(false);
    } else if (snapshot.state === "cancelled") {
      setError("Horde 任务已取消");
      setBusy(false);
    }
    // queued / processing：保持 busy，交给轮询 effect 跟进
  }, []);

  // Horde 轮询：递归 setTimeout 串行轮询（请求不并发叠加）；alive 守卫确保
  // 卸载/取消/换任务后，迟到的旧 queued 快照不会覆盖已写入的终态。
  // 轮询请求失败只明示错误并继续轮询（不重提交任务）。
  useEffect(() => {
    if (!job || !jobActive(job)) return;
    const id = job.id;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      api
        .hordeJob(id)
        .then((snapshot) => {
          if (alive) applySnapshot(snapshot);
        })
        .catch((e) => {
          if (alive) setPollError((e as Error).message);
        })
        .finally(() => {
          if (alive) timer = setTimeout(tick, HORDE_POLL_INTERVAL_MS);
        });
    };
    timer = setTimeout(tick, HORDE_POLL_INTERVAL_MS);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [job, applySnapshot]);

  const generate = async () => {
    if (!model || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    setResult(null);
    setJob(null);
    try {
      if (isHordeModel(model)) {
        // Horde 走异步任务：提交拿到快照后由轮询 effect 跟进；失败不自动重提交。
        applySnapshot(await api.createHordeJob({ model, prompt: prompt.trim(), size }));
      } else {
        setResult(await api.generateImage({ model, prompt: prompt.trim(), size }));
        setBusy(false);
      }
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const cancelJob = async () => {
    if (!job || !jobActive(job)) return;
    setCancelling(true);
    try {
      applySnapshot(await api.cancelHordeJob(job.id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCancelling(false);
    }
  };

  const saveHordeKey = async () => {
    const key = hordeKey.trim();
    if (!key) return;
    setKeyBusy(true);
    setKeyError(null);
    setKeyNote(null);
    try {
      const config = await api.saveHordeKey(key);
      setHordeConfig(config);
      setHordeKey(""); // 保存后清空输入框，明文不回显
      setKeyNote(config.configured ? `已保存 · 当前托管 ${config.keyMasked ?? ""}` : "已保存");
      // Key 配置后 /api/image/models 才会列出 aihorde/ 条目，顺手刷新模型列表
      void loadModels();
    } catch (e) {
      setKeyError((e as Error).message);
    } finally {
      setKeyBusy(false);
    }
  };

  const saveHexideKey = async () => {
    const key = hexideKey.trim();
    if (!key) return;
    setHexideKeyBusy(true);
    setHexideKeyError(null);
    setHexideKeyNote(null);
    try {
      const config = await api.saveHexideKey(key);
      setHexideConfig(config);
      setHexideKey("");
      setHexideKeyNote(config.configured ? `已保存 · 当前托管 ${config.keyMasked ?? ""}` : "已保存");
      // Key 托管后才会列出 hexide/ 条目，顺手刷新模型列表。
      void loadModels();
    } catch (e) {
      setHexideKeyError((e as Error).message);
    } finally {
      setHexideKeyBusy(false);
    }
  };

  const hordeWaiting = jobActive(job);
  const sizeOptions = sizesForModel(model);

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>生图</h3>
          <p className="muted small">
            池内可生图的模型 {models.length} 个 · 生成后自动落盘到平台数据目录
          </p>
        </div>
        <button type="button" className="link" onClick={() => void loadModels()}>
          刷新模型
        </button>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {pollError ? <p className="error-text">轮询失败：{pollError}（每 5 秒自动重试）</p> : null}

      <div className="row">
        <label className="field">
          <span>模型</span>
          <select value={model} onChange={(e) => setModel(e.target.value)} disabled={busy}>
            {models.length === 0 ? <option value="">（没有可生图的模型）</option> : null}
            {models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name || item.id}
                {item.ownedBy ? ` · ${item.ownedBy}` : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>尺寸</span>
          <select value={size} onChange={(e) => setSize(e.target.value)} disabled={busy}>
            {sizeOptions.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
      </div>

      {/* Key 托管入口：未配置时后端不列 Horde 模型，所以不能只在选中 Horde 模型时显示。 */}
      {isHordeModel(model) || hordeConfig !== null ? (
        <>
          <div className="row">
            <label className="field">
              <span>AI Horde API Key</span>
              <input
                type="password"
                autoComplete="off"
                value={hordeKey}
                placeholder={
                  hordeConfig?.configured
                    ? "已托管密钥，可输入新 Key 覆盖"
                    : "必须配置本人有效 Key（匿名 Key 会被后端拒绝）"
                }
                onChange={(e) => setHordeKey(e.target.value)}
                disabled={keyBusy || busy}
              />
            </label>
            <button
              type="button"
              onClick={() => void saveHordeKey()}
              disabled={keyBusy || busy || !hordeKey.trim()}
            >
              {keyBusy ? "保存中…" : "保存 Key"}
            </button>
            <span className="muted small">
              {hordeConfig
                ? hordeConfig.configured
                  ? `已托管 ${hordeConfig.keyMasked ?? ""}`
                  : "未托管有效 Key（未配置时后端不会列出 Horde 模型）"
                : "Key 配置状态未知"}
            </span>
          </div>
          <p className="muted small">
            隐私提示：AI Horde 的提示词会发送给公共工作者处理，请勿包含个人隐私或敏感内容。
          </p>
        </>
      ) : null}
      {keyNote ? <p className="muted small">{keyNote}</p> : null}
      {keyError ? <p className="error-text">{keyError}</p> : null}

      {/* Hexide Key 托管入口：未配置时后端不列 hexide/ 模型，所以不能只在选中时才显示。 */}
      {isHexideModel(model) || hexideConfig !== null ? (
        <>
          <div className="row">
            <label className="field">
              <span>Hexide API Key</span>
              <input
                type="password"
                autoComplete="off"
                value={hexideKey}
                placeholder={
                  hexideConfig?.configured
                    ? "已托管密钥，可输入新 Key 覆盖"
                    : "sk-hex-…（未配置时后端不会列出 Hexide 模型）"
                }
                onChange={(e) => setHexideKey(e.target.value)}
                disabled={hexideKeyBusy || busy}
              />
            </label>
            <button
              type="button"
              onClick={() => void saveHexideKey()}
              disabled={hexideKeyBusy || busy || !hexideKey.trim()}
            >
              {hexideKeyBusy ? "保存中…" : "保存 Key"}
            </button>
            <span className="muted small">
              {hexideConfig
                ? hexideConfig.configured
                  ? `已托管 ${hexideConfig.keyMasked ?? ""}`
                  : "未托管有效 Key（未配置时后端不会列出 Hexide 模型）"
                : "Key 配置状态未知"}
            </span>
          </div>
          {isHexideModel(model) ? (
            <p className="muted small">
              Hexide 上游会忽略尺寸参数，固定输出 1536x1024。
            </p>
          ) : null}
        </>
      ) : null}
      {hexideKeyNote ? <p className="muted small">{hexideKeyNote}</p> : null}
      {hexideKeyError ? <p className="error-text">{hexideKeyError}</p> : null}

      <label className="field">
        <span>提示词</span>
        <textarea
          rows={3}
          value={prompt}
          placeholder="例如：一只戴宇航头盔的橘猫，白色背景，简洁插画"
          onChange={(e) => setPrompt(e.target.value)}
          disabled={busy}
        />
      </label>

      <div className="row">
        <button disabled={busy || !model || !prompt.trim()} onClick={() => void generate()}>
          {busy ? "生成中…" : "生成图片"}
        </button>
        {hordeWaiting && job ? (
          <span className="muted small">
            {job.state === "queued"
              ? `排队中 · 第 ${job.queue_position ?? "?"} 位`
              : "Horde 工作者处理中"}
            {typeof job.wait_time === "number" && job.wait_time > 0
              ? ` · 预计 ~${job.wait_time} 秒`
              : ""}
          </span>
        ) : busy ? (
          <span className="muted small">正在调用上游，图片模型通常要十几秒</span>
        ) : null}
        {hordeWaiting ? (
          <button
            type="button"
            className="link"
            onClick={() => void cancelJob()}
            disabled={cancelling}
          >
            {cancelling ? "取消中…" : "取消任务"}
          </button>
        ) : null}
      </div>

      {result ? (
        <div className="image-gen-result">
          <img className="image-gen-preview" src={result.url} alt={prompt} />
          <div className="muted small">
            已落盘 · {result.size ?? size} · {(result.bytes / 1024).toFixed(0)} KB
            <br />
            <code className="path">{result.path}</code>
          </div>
        </div>
      ) : null}
    </div>
  );
}
