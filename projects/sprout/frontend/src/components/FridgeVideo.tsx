import { useState, type ReactNode } from "react";

interface FridgeVideoProps {
  src: string;
  testId: string;
  onReady: () => void;
  onError: () => void;
  children?: ReactNode;
}

export function FridgeVideo({ src, testId, onReady, onError, children }: FridgeVideoProps) {
  const [ready, setReady] = useState(false);
  const markReady = () => {
    if (ready) return;
    setReady(true);
    onReady();
  };
  return (
    <div className="sp-fridge-video-frame">
      <video
        className="sp-fridge-video"
        src={src}
        controls
        crossOrigin="anonymous"
        preload="metadata"
        onLoadedMetadata={markReady}
        onLoadedData={markReady}
        onCanPlay={markReady}
        onError={onError}
        data-testid={testId}
      >
        {children}
      </video>
      {!ready && (
        <p role="status" className="sp-fridge-video-status">
          Fetching video…
        </p>
      )}
    </div>
  );
}
