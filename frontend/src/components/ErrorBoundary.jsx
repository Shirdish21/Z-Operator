import React from "react";
import { AlertCircle, RefreshCw } from "lucide-react";

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error) {
    let message = error?.message || "An unexpected interface error occurred.";
    try {
      const parsed = JSON.parse(message);
      if (parsed && parsed.error && parsed.operationType) {
        message = `Cloud sync permission error (${parsed.operationType} on ${parsed.path || "data"}): ${parsed.error}`;
      }
    } catch {
      // Plain error message
    }
    return { hasError: true, message };
  }

  componentDidCatch(error, info) {
    console.error("Z-Operator UI ErrorBoundary caught:", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-[#000000] px-4 text-white">
          <div className="w-full max-w-md rounded-2xl border border-rose-500/40 bg-[#262626] p-6 text-center shadow-2xl">
            <AlertCircle className="mx-auto mb-3 h-8 w-8 text-rose-400" />
            <h2 className="text-base font-bold text-white">Something went wrong</h2>
            <p className="mt-2 break-words text-xs text-[#A3A3A3]">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="btn-primary mt-5 inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reload Console
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
