import { useEffect } from "react";
import { Button } from "@ui-sdk/react/button";
import { Critter } from "./critters/Critter";
import { BOOT_RETRY_MS } from "./steady";

interface UnavailableProps {
  attempt: number;
  online: boolean;
  onRetry: () => void;
}

export function Unavailable({ attempt, online, onRetry }: UnavailableProps) {
  useEffect(() => {
    if (!online) return;
    const timer = setTimeout(onRetry, BOOT_RETRY_MS[Math.min(attempt, BOOT_RETRY_MS.length - 1)]);
    return () => clearTimeout(timer);
  }, [attempt, online, onRetry]);

  return (
    <main className="sf-empty" role="alert">
      <span><Critter id="red-panda" mood="check" /></span>
      <h1>{online ? "Sprout is taking a moment" : "You are offline"}</h1>
      <p>
        {online
          ? "Your progress is safe. This page keeps trying and opens as soon as it can."
          : "Your progress is safe. Sprout opens when your connection is back."}
      </p>
      <Button className="sf-btn" onClick={onRetry}>Try again now</Button>
    </main>
  );
}
