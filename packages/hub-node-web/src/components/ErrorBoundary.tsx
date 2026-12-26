import { Component, type PropsWithChildren } from "react";
import { isDynamicImportError, tryRecoverChunkError } from "@/lib/chunk-recovery";

export interface ErrorBoundaryProps extends PropsWithChildren {
  onResetHome?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  recovering: boolean;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    error: null,
    recovering: false,
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error, recovering: false };
  }

  componentDidCatch(error: Error): void {
    if (isDynamicImportError(error) && tryRecoverChunkError()) {
      this.setState({ recovering: true });
    }
  }

  private handleReload = (): void => {
    if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  private handleResetHome = (): void => {
    this.props.onResetHome?.();
    this.setState({ error: null, recovering: false });
  };

  render() {
    const { error, recovering } = this.state;
    if (!error) return this.props.children;

    const isChunkDrift = isDynamicImportError(error);
    const title = isChunkDrift ? "页面资源已更新" : "界面遇到渲染异常";
    const description = isChunkDrift
      ? recovering
        ? "检测到新版节点前端资源，正在自动刷新页面以同步最新界面…"
        : "检测到新版节点前端资源，需要刷新页面以同步最新界面。"
      : "当前视图渲染时出现意外错误，可刷新页面或重置返回首页。";

    return (
      <div className="flex h-full min-h-screen items-center justify-center bg-[#F5F5F7] p-6 text-[#1D1D1F]">
        <div className="w-full max-w-[440px] rounded-[22px] border border-[#E8E8ED] bg-[#FFFFFF] p-7 shadow-[var(--sh-card)]">
          <div className="text-[11px] font-medium uppercase tracking-[0.06em] text-[#86868B]">
            Hub-Node
          </div>
          <h1 className="mt-2 text-[20px] font-semibold leading-snug text-[#1D1D1F]">
            {title}
          </h1>
          <p className="mt-2 text-[14px] leading-relaxed text-[#6E6E73]">
            {description}
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex h-10 cursor-pointer items-center justify-center rounded-full bg-[#007AFF] px-5 text-[13px] font-medium text-white transition-colors hover:bg-[#0071E3] active:scale-[0.985]"
            >
              立即刷新页面
            </button>
            <button
              type="button"
              onClick={this.handleResetHome}
              className="inline-flex h-10 cursor-pointer items-center justify-center rounded-full bg-[#E8E8ED] px-4 text-[13px] font-medium text-[#1D1D1F] transition-colors hover:bg-[#DDDDE3] active:scale-[0.985]"
            >
              返回首页
            </button>
          </div>

          <details className="mt-5 border-t border-[#EBEBF0] pt-3.5">
            <summary className="cursor-pointer select-none text-[12px] font-medium text-[#86868B] transition-colors hover:text-[#1D1D1F]">
              查看技术详情
            </summary>
            <div className="mt-2.5 max-h-48 overflow-auto rounded-[12px] bg-[#F5F5F7] p-3 font-mono text-[11px] leading-relaxed text-[#6E6E73]">
              <div className="break-words text-[#1D1D1F]">
                {error.message || String(error)}
              </div>
              {error.stack && (
                <pre className="mt-2 whitespace-pre-wrap break-words text-[10.5px] text-[#6E6E73]">
                  {error.stack}
                </pre>
              )}
            </div>
          </details>
        </div>
      </div>
    );
  }
}
