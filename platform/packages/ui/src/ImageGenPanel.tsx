import { useCallback, useEffect, useState } from "react";
import { api, type ImageGenResult } from "./api.js";

interface ImageModel {
  id: string;
  name?: string;
  ownedBy?: string;
}

const SIZES = ["1024x1024", "2048x2048"];

/**
 * 生图面板：填提示词 → 点按钮 → 出图并落盘。
 *
 * 图由服务端调网关的图片端点生成并写到 `dataDir/images/`，面板这边只负责
 * 传参、显示预览与落盘路径——所以图不会因为刷新页面就没了。
 *
 * 可用模型是运行时查的（`/api/image/models` 读引擎目录里 kind=image 且
 * 声明能生图的条目），不写死模型名：池里换模型、或者某家下架，面板自己跟上。
 */
export default function ImageGenPanel() {
  const [models, setModels] = useState<ImageModel[]>([]);
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [size, setSize] = useState(SIZES[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImageGenResult | null>(null);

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

  const generate = async () => {
    if (!model || !prompt.trim()) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.generateImage({ model, prompt: prompt.trim(), size }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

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
            {SIZES.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
      </div>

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
        {busy ? <span className="muted small">正在调用上游，图片模型通常要十几秒</span> : null}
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
