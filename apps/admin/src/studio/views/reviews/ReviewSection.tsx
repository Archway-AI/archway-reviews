import type { ReactNode } from "react";

export function ReviewSection(props: { title: string; description: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
      <h3 className="text-[15px] leading-5 font-semibold">{props.title}</h3>
      <p className="text-[13px] leading-[18px] text-ds-dim">{props.description}</p>
      {props.children}
    </section>
  );
}
