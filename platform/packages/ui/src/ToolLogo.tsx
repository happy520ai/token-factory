import { useState } from "react";
import type { CatalogTool } from "./tool-catalog.js";

export default function ToolLogo({ tool, detail = false }: { tool: CatalogTool; detail?: boolean }) {
  const [failedIcon, setFailedIcon] = useState<string | null>(null);

  return (
    <span className={detail ? "tool-logo tool-detail-mark" : "tool-logo"} aria-hidden="true" data-tool-icon={tool.id}>
      {failedIcon !== tool.icon ? <img src={tool.icon} alt="" width={detail ? 36 : 26} height={detail ? 36 : 26} loading={detail ? "eager" : "lazy"} decoding="async" onError={() => setFailedIcon(tool.icon)} /> : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8 9h8M8 12h8M8 15h5"/></svg>}
    </span>
  );
}
