import type { ReactNode } from "react";
import { Critter } from "../critters/Critter";

export function EmptyShelf({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="sf-shelf-empty">
      <span><Critter id="red-panda" mood="check" /></span>
      <h2>{title}</h2>
      <p>{children}</p>
      {action}
    </section>
  );
}
