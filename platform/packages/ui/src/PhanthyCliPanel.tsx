import { useCallback, useEffect, useState } from "react";
import CCodePanel from "./CCodePanel.js";
import { api } from "./api.js";

const phanthyTerminalApi = {
  terminalPath: "/api/phanthy/cli",
  ccodeStatus: api.phanthyCliStatus,
  ccodeConnect: api.phanthyCliConnect,
  ccodeCreateSession: api.phanthyCliCreateSession,
  ccodeTicket: api.phanthyCliTicket,
  ccodeStopSession: api.phanthyCliStopSession,
};

/** The interactive Phanthy Code CLI is run and authorized by official PCL. */
export default function PhanthyCliPanel() {
  const [status, setStatus] = useState<{ configured: boolean; issues: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.phanthyCliStatus();
      setStatus({ configured: next.configured, issues: next.issues });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return <section className="stack">
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>Phanthy Code · 官方 PCL 终端</h3>
          <p className="muted small">通过已登录的官方 PCL 启动 Phanthy Code 原生终端；不读取登录凭证、不模拟上游请求。模型权限由 Phanthy 服务端决定，PCL 登录成功不代表 CLI/ACP 权限已开通。</p>
        </div>
        <div className="row">
          {status ? <span className={`badge ${status.configured ? "running" : "starting"}`}>{status.configured ? "PCL 已登录 · CLI 可启动" : "未就绪"}</span> : null}
          <button className="secondary small" onClick={() => void load()}>刷新</button>
        </div>
      </div>
      {error ? <p className="error-text">状态读取失败：{error}</p> : null}
      {status?.issues.length ? <ul className="ccode-issues">{status.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul> : null}
      <p className="muted small">新会话默认在服务端数据目录的 phanthy-cli/work 工作区启动，权限由官方 Codeo/PCL 交互处理。开始任务前确认该目录中没有不应提交给模型的文件。</p>
    </div>
    <CCodePanel clientApi={phanthyTerminalApi} pageTitle="Phanthy Code 官方 PCL 终端" description="官方 PCL 交互会话由受控 PTY 承载；模型权限仍由 Phanthy 服务端决定。" allowConnectMode={false} />
  </section>;
}
