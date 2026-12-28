import { Component, Suspense, type ReactNode } from "react";
import { Button } from "@ui-sdk/react/button";
import { reloadForNewVersion } from "./steady";

interface LazyBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
}

class LoadFailure extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    reloadForNewVersion(error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="sf-empty" role="alert">
        <h1>This page did not load</h1>
        <p>Sprout may have just been updated. Your place is saved.</p>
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
