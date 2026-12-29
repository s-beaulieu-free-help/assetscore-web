import { createElement } from "react";

export function DeletionNotice({ message, className }: { message: string; className?: string }) {
  if (!message) return null;
  return createElement("p", { role: "alert", className }, message);
}
