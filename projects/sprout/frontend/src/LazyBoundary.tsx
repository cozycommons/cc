import { Component, Suspense, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";

interface LazyBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
}

class LoadFailure extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="sf-empty" role="alert">
        <h1>This page did not load</h1>
        <Button className="sf-btn" onClick={() => window.location.reload()}>Reload Sprout</Button>
      </section>
    );
  }
}

export function LazyBoundary({ children, fallback = <p className="sf-loading" role="status">Loading</p> }: LazyBoundaryProps) {
  return (
    <LoadFailure>
      <Suspense fallback={fallback}>{children}</Suspense>
    </LoadFailure>
  );
}
