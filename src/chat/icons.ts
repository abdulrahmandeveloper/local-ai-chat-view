export type ChatIcon = "copy" | "check" | "sparkle";

const paths: Record<ChatIcon, string[]> = {
  copy: [
    "M8 8V4h12v12h-4",
    "M4 8h12v12H4z",
  ],
  check: ["m5 12 4 4L19 6"],
  sparkle: [
    "m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z",
    "m19 16 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z",
  ],
};

export function createIcon(name: ChatIcon): SVGSVGElement {
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  for (const data of paths[name]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", data);
    icon.append(path);
  }
  return icon;
}
