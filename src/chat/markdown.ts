import { createIcon } from "./icons";

export function renderMarkdown(
  container: HTMLElement,
  source: string,
  onCopyCode: (code: string, button: HTMLButtonElement) => void,
): void {
  container.replaceChildren();
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = line.match(/^\s*```([\w+-]*)\s*$/);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) {index += 1;}
      appendCodeBlock(container, codeLines.join("\n"), fence[1], onCopyCode);
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const element = document.createElement(`h${heading[1].length}`);
      appendInlineMarkdown(element, heading[2]);
      container.append(element);
      index += 1;
      continue;
    }

    if (index + 1 < lines.length && isTableDivider(lines[index + 1])) {
      index = appendTable(container, lines, index);
      continue;
    }

    const listMatch = line.match(/^\s{0,3}([-+*]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      index = appendList(container, lines, index, /^\d/.test(listMatch[1]));
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const quote = document.createElement("blockquote");
      while (index < lines.length && /^\s{0,3}>\s?/.test(lines[index])) {
        const paragraph = document.createElement("p");
        appendInlineMarkdown(
          paragraph,
          lines[index].replace(/^\s{0,3}>\s?/, ""),
        );
        quote.append(paragraph);
        index += 1;
      }
      container.append(quote);
      continue;
    }

    if (/^\s{0,3}([-*_]\s*){3,}$/.test(line)) {
      container.append(document.createElement("hr"));
      index += 1;
      continue;
    }

    const paragraphLines = [line];
    index += 1;
    while (
      index < lines.length &&
      lines[index].trim() &&
      !isBlockStart(lines, index)
    ) {
      paragraphLines.push(lines[index]);
      index += 1;
    }
    const paragraph = document.createElement("p");
    paragraphLines.forEach((paragraphLine, lineIndex) => {
      if (lineIndex > 0) {paragraph.append(document.createElement("br"));}
      appendInlineMarkdown(paragraph, paragraphLine);
    });
    container.append(paragraph);
  }
}

function appendCodeBlock(
  container: HTMLElement,
  codeText: string,
  language: string,
  onCopyCode: (code: string, button: HTMLButtonElement) => void,
): void {
  const block = document.createElement("section");
  block.className = "code-block";
  const toolbar = document.createElement("div");
  toolbar.className = "code-block__toolbar";
  const languageLabel = document.createElement("span");
  languageLabel.textContent = language || "Code";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "icon-button code-block__copy";
  copy.append(createIcon("copy"));
  copy.title = "Copy code";
  copy.setAttribute("aria-label", "Copy code block");
  copy.addEventListener("click", () => onCopyCode(codeText, copy));
  toolbar.append(languageLabel, copy);

  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = codeText;
  if (language) {code.dataset.language = language;}
  pre.append(code);
  block.append(toolbar, pre);
  container.append(block);
}

function appendList(
  container: HTMLElement,
  lines: string[],
  start: number,
  ordered: boolean,
): number {
  const list = document.createElement(ordered ? "ol" : "ul");
  const pattern = ordered
    ? /^\s{0,3}\d+[.)]\s+(.+)$/
    : /^\s{0,3}[-+*]\s+(.+)$/;
  let index = start;
  while (index < lines.length) {
    const match = lines[index].match(pattern);
    if (!match) {break;}
    const item = document.createElement("li");
    appendInlineMarkdown(item, match[1]);
    list.append(item);
    index += 1;
  }
  container.append(list);
  return index;
}

function appendTable(
  container: HTMLElement,
  lines: string[],
  start: number,
): number {
  const headers = splitTableRow(lines[start]);
  const table = document.createElement("table");
  const head = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const header of headers) {
    const cell = document.createElement("th");
    appendInlineMarkdown(cell, header);
    headerRow.append(cell);
  }
  head.append(headerRow);
  table.append(head);

  const body = document.createElement("tbody");
  let index = start + 2;
  while (index < lines.length && lines[index].includes("|")) {
    const row = document.createElement("tr");
    for (const value of splitTableRow(lines[index])) {
      const cell = document.createElement("td");
      appendInlineMarkdown(cell, value);
      row.append(cell);
    }
    body.append(row);
    index += 1;
  }
  table.append(body);
  const wrapper = document.createElement("div");
  wrapper.className = "table-scroll";
  wrapper.append(table);
  container.append(wrapper);
  return index;
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function isTableDivider(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function isBlockStart(lines: string[], index: number): boolean {
  return (
    /^\s*```/.test(lines[index]) ||
    /^\s{0,3}#{1,6}\s/.test(lines[index]) ||
    /^\s{0,3}([-+*]|\d+[.)])\s+/.test(lines[index]) ||
    /^\s{0,3}>/.test(lines[index]) ||
    /^\s{0,3}([-*_]\s*){3,}$/.test(lines[index]) ||
    (index + 1 < lines.length && isTableDivider(lines[index + 1]))
  );
}

function appendInlineMarkdown(container: HTMLElement, source: string): void {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_)/g;
  let lastIndex = 0;
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      container.append(document.createTextNode(source.slice(lastIndex, index)));
    }
    const token = match[0];
    const content = token.startsWith("`")
      ? token.slice(1, -1)
      : token.startsWith("**") || token.startsWith("__")
        ? token.slice(2, -2)
        : token.slice(1, -1);
    const element = document.createElement(
      token.startsWith("`")
        ? "code"
        : token.startsWith("**") || token.startsWith("__")
          ? "strong"
          : "em",
    );
    element.textContent = content;
    container.append(element);
    lastIndex = index + token.length;
  }
  if (lastIndex < source.length) {
    container.append(document.createTextNode(source.slice(lastIndex)));
  }
}
