import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { TeamCopyButton } from "./TeamControls";

function safeTeamLink(url: string) {
  try {
    const parsed = new URL(url);
    if (["http:", "https:", "mailto:"].includes(parsed.protocol)) return parsed.href;
  } catch {
    return "";
  }
  return "";
}

const components: Components = {
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary underline underline-offset-2"
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  img: ({ alt }) => <>{alt}</>,
  table: ({ children }) => (
    <div className="max-w-full overflow-x-auto">
      <table className="w-max min-w-full border-collapse text-left text-sm">{children}</table>
    </div>
  ),
  pre: ({ node, children }) => {
    const code = node?.children[0];
    const text = code?.type === "element" ? code.children[0] : null;
    return (
      <div className="overflow-hidden rounded-lg border border-border/70 bg-muted/50">
        <div className="flex items-center justify-end border-b border-border/60 px-1 py-0.5">
          <TeamCopyButton
            value={text?.type === "text" ? text.value.replace(/\n$/u, "") : ""}
            label="复制代码"
          />
        </div>
        <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">{children}</pre>
      </div>
    );
  },
};

export const TeamMessageMarkdown = memo(function TeamMessageMarkdown({ text }: { text: string }) {
  return (
    <div className="xtwork-team-markdown min-w-0 select-text space-y-2 text-sm leading-relaxed [overflow-wrap:anywhere]">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={safeTeamLink}
        skipHtml
      >
        {text}
      </Markdown>
    </div>
  );
});
