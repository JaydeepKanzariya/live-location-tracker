import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  name: string;
  fallback?: ReactNode;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Intentionally silent at INFO and never logs coordinates.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback;
      return (
        <div
          role="alert"
          className="signal-solid rounded-2xl p-4 text-[13px]"
          style={{ color: 'var(--text)' }}
        >
          <p className="font-medium">Unable to render {this.props.name}.</p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false })}
            className="signal-pressable mt-2 rounded-[10px] px-3 py-1.5 text-[12px] font-medium"
            style={{
              background: 'var(--surface-2)',
              border: '1px solid var(--border)',
              color: 'var(--text)',
            }}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
