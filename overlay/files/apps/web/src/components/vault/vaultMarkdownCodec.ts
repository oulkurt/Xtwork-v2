import type { JSONContent } from "@tiptap/core";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderInlineMarkdownToHtml(text: string): string {
  const placeholders: string[] = [];
  const hold = (html: string): string => {
    const token = `\u0000HOLD${placeholders.length}\u0000`;
    placeholders.push(html);
    return token;
  };

  let out = text;

  out = out.replace(/`([^`\n]+)`/g, (_, code: string) =>
    hold(`<code>${escapeHtml(code)}</code>`),
  );

  out = out.replace(/!\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)/g, (_, alt: string, angled?: string, plain?: string) => {
    const src = (angled ?? plain ?? "").trim();
    return hold(
      `<img data-vault-image="true" data-vault-src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" src="" />`,
    );
  });

  out = out.replace(
    new RegExp("\\[\\[([^\\[\\]\\n|]+)(?:\\|([^\\[\\]\\n]+))?\\]\\]", "g"),
    (_, target: string, label?: string) => {
      const cleanTarget = target.trim();
      const cleanLabel = (label ?? cleanTarget).trim();
      return hold(
        `<span data-vault-wikilink="${escapeHtml(cleanTarget)}" data-vault-label="${escapeHtml(cleanLabel)}">[${escapeHtml(cleanLabel)}]</span>`,
      );
    },
  );

  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => {
    const safeHref = /^(https?:|mailto:|#)/i.test(href.trim()) ? href.trim() : "#";
    return hold(
      `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a>`,
    );
  });

  out = escapeHtml(out);
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/~~([^~]+)~~/g, "<s>$1</s>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");

  for (let idx = 0; idx < placeholders.length; idx += 1) {
    out = out.replace(`\u0000HOLD${idx}\u0000`, () => placeholders[idx]!);
  }
  return out;
}

function listIndentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 2;
    else break;
  }
  return width;
}

function renderNestedListHtml(
  items: ReadonlyArray<{ readonly indent: number; readonly contentHtml: string }>,
  tag: "ul" | "ol",
): string {
  if (items.length === 0) return "";
  const buildLevel = (startIdx: number, baseIndent: number): { html: string; nextIdx: number } => {
    const parts: string[] = [];
    let idx = startIdx;
    while (idx < items.length) {
      const item = items[idx]!;
      if (item.indent < baseIndent) break;
      if (item.indent > baseIndent) {
        const nested = buildLevel(idx, item.indent);
        if (parts.length > 0) {
          parts[parts.length - 1] = `${parts[parts.length - 1]!.slice(0, -5)}${nested.html}</li>`;
        } else {
          parts.push(`<li>${nested.html}</li>`);
        }
        idx = nested.nextIdx;
        continue;
      }
      parts.push(`<li><p>${item.contentHtml}</p></li>`);
      idx += 1;
    }
    return { html: `<${tag}>${parts.join("")}</${tag}>`, nextIdx: idx };
  };
  return buildLevel(0, items[0]!.indent).html;
}

export function markdownBodyToTiptapHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    const fenceMatch = line.match(/^```([A-Za-z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").match(/^```\s*$/)) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      blocks.push(`<pre><code${cls}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    if (/^(?:---|\*\*\*|___)\s*$/.test(line.trim())) {
      blocks.push("<hr />");
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      blocks.push(`<h${level}>${renderInlineMarkdownToHtml(headingMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    const standaloneImageMatch = line.trim().match(/^!\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/);
    if (standaloneImageMatch) {
      const alt = standaloneImageMatch[1] ?? "";
      const src = (standaloneImageMatch[2] ?? standaloneImageMatch[3] ?? "").trim();
      blocks.push(
        `<img data-vault-image="true" data-vault-src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" src="" />`,
      );
      i += 1;
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").startsWith(">")) {
        quoteLines.push((lines[i] ?? "").replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(`<blockquote><p>${renderInlineMarkdownToHtml(quoteLines.join("\n"))}</p></blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i] ?? "")) {
        const match = (lines[i] ?? "").match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
        if (match) {
          const checked = match[1]!.toLowerCase() === "x";
          items.push(
            `<li data-type="taskItem" data-checked="${checked ? "true" : "false"}"><p>${renderInlineMarkdownToHtml(match[2]!)}</p></li>`,
          );
        }
        i += 1;
      }
      blocks.push(`<ul data-type="taskList">${items.join("")}</ul>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: Array<{ indent: number; contentHtml: string }> = [];
      while (
        i < lines.length &&
        /^\s*[-*+]\s+/.test(lines[i] ?? "") &&
        !/^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i] ?? "")
      ) {
        const rawLine = lines[i] ?? "";
        items.push({
          indent: listIndentWidth(rawLine),
          contentHtml: renderInlineMarkdownToHtml(rawLine.replace(/^\s*[-*+]\s+/, "")),
        });
        i += 1;
      }
      blocks.push(renderNestedListHtml(items, "ul"));
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ indent: number; contentHtml: string }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        const rawLine = lines[i] ?? "";
        items.push({
          indent: listIndentWidth(rawLine),
          contentHtml: renderInlineMarkdownToHtml(rawLine.replace(/^\s*\d+\.\s+/, "")),
        });
        i += 1;
      }
      blocks.push(renderNestedListHtml(items, "ol"));
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !(lines[i] ?? "").match(/^```/) &&
      !(lines[i] ?? "").match(/^#{1,6}\s+/) &&
      !(lines[i] ?? "").startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? "") &&
      !/^(?:---|\*\*\*|___)\s*$/.test((lines[i] ?? "").trim())
    ) {
      paraLines.push(lines[i] ?? "");
      i += 1;
    }
    blocks.push(`<p>${paraLines.map(renderInlineMarkdownToHtml).join("<br />")}</p>`);
  }

  return blocks.length > 0 ? blocks.join("") : "<p></p>";
}

function serializeInlineNodes(nodes: ReadonlyArray<JSONContent> | undefined): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes
    .map((node) => {
      if (node.type === "hardBreak") return "\n";
      if (node.type === "vaultWikiLink") {
        const target = String(node.attrs?.target ?? "").trim();
        const label = String(node.attrs?.label ?? "").trim();
        return label && label !== target ? `[[${target}|${label}]]` : `[[${target}]]`;
      }
      if (node.type === "vaultImage") {
        const src = String(node.attrs?.src ?? "").trim();
        const alt = String(node.attrs?.alt ?? "");
        return src.includes(" ") ? `![${alt}](<${src}>)` : `![${alt}](${src})`;
      }
      if (node.type === "text") {
        let text = node.text ?? "";
        const marks = node.marks ?? [];
        for (const mark of marks) {
          if (mark.type === "code") text = `\`${text}\``;
          else if (mark.type === "bold") text = `**${text}**`;
          else if (mark.type === "italic") text = `*${text}*`;
          else if (mark.type === "strike") text = `~~${text}~~`;
          else if (mark.type === "link") {
            const href = String(mark.attrs?.href ?? "");
            text = `[${text}](${href})`;
          }
        }
        return text;
      }
      return serializeInlineNodes(node.content);
    })
    .join("");
}

function serializeBlockNode(node: JSONContent): string {
  switch (node.type) {
    case "heading": {
      const level = Math.max(1, Math.min(6, Number(node.attrs?.level ?? 1)));
      return `${"#".repeat(level)} ${serializeInlineNodes(node.content)}`;
    }
    case "paragraph":
      return serializeInlineNodes(node.content);
    case "codeBlock": {
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language : "";
      const body = (node.content ?? []).map((child) => child.text ?? "").join("");
      return `\`\`\`${lang}\n${body}\n\`\`\``;
    }
    case "blockquote": {
      const inner = (node.content ?? []).map(serializeBlockNode).join("\n");
      return inner
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    }
    case "horizontalRule":
      return "---";
    case "vaultImage": {
      const src = String(node.attrs?.src ?? "").trim();
      const alt = String(node.attrs?.alt ?? "");
      return `![${alt}](<${src}>)`;
    }
    case "taskList":
      return (node.content ?? [])
        .map((item) => {
          const checked = item.attrs?.checked === true;
          const text = (item.content ?? []).map(serializeBlockNode).join("\n");
          return `- [${checked ? "x" : " "}] ${text}`;
        })
        .join("\n");
    case "bulletList":
      return (node.content ?? [])
        .map((item) => {
          const text = (item.content ?? []).map(serializeBlockNode).join("\n");
          return `- ${text}`;
        })
        .join("\n");
    case "orderedList":
      return (node.content ?? [])
        .map((item, idx) => {
          const text = (item.content ?? []).map(serializeBlockNode).join("\n");
          return `${idx + 1}. ${text}`;
        })
        .join("\n");
    default:
      return (node.content ?? []).map(serializeBlockNode).join("\n\n");
  }
}

export function tiptapJsonToMarkdown(doc: JSONContent): string {
  const blocks = (doc.content ?? []).map(serializeBlockNode);
  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n");
}
