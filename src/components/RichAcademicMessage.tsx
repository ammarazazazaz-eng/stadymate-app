import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface RichAcademicMessageProps {
  content: string;
  isUser?: boolean;
  copyCodeLabel?: string;
  copiedLabel?: string;
}

const LATEX_SYMBOLS: Array<[RegExp, string]> = [
  [/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1) / ($2)'],
  [/\\sqrt\{([^{}]+)\}/g, '√($1)'],
  [/\\sum/g, '∑'],
  [/\\prod/g, '∏'],
  [/\\int/g, '∫'],
  [/\\infty/g, '∞'],
  [/\\approx/g, '≈'],
  [/\\neq|\\ne(?![a-zA-Z])/g, '≠'],
  [/\\leq|\\le(?![a-zA-Z])/g, '≤'],
  [/\\geq|\\ge(?![a-zA-Z])/g, '≥'],
  [/\\pm/g, '±'],
  [/\\times/g, '×'],
  [/\\cdot/g, '·'],
  [/\\div/g, '÷'],
  [/\\Rightarrow/g, '⇒'],
  [/\\rightarrow|\\to(?![a-zA-Z])/g, '→'],
  [/\\Leftarrow/g, '⇐'],
  [/\\leftarrow/g, '←'],
  [/\\Leftrightarrow|\\iff/g, '⇔'],
  [/\\forall/g, '∀'],
  [/\\exists/g, '∃'],
  [/\\in(?![a-zA-Z])/g, '∈'],
  [/\\notin/g, '∉'],
  [/\\subset/g, '⊂'],
  [/\\subseteq/g, '⊆'],
  [/\\cup/g, '∪'],
  [/\\cap/g, '∩'],
  [/\\emptyset/g, '∅'],
  [/\\alpha/g, 'α'],
  [/\\beta/g, 'β'],
  [/\\gamma/g, 'γ'],
  [/\\delta/g, 'δ'],
  [/\\Delta/g, 'Δ'],
  [/\\theta/g, 'θ'],
  [/\\lambda/g, 'λ'],
  [/\\mu/g, 'μ'],
  [/\\pi/g, 'π'],
  [/\\sigma/g, 'σ'],
  [/\\Sigma/g, 'Σ'],
  [/\\phi/g, 'φ'],
  [/\\omega/g, 'ω'],
  [/\\Omega/g, 'Ω'],
  [/\\partial/g, '∂'],
  [/\\nabla/g, '∇'],
  [/\\degree|\^\\circ/g, '°'],
  [/\\left|\\right/g, ''],
  [/\\text\{([^{}]+)\}/g, '$1'],
  [/\\mathrm\{([^{}]+)\}/g, '$1'],
  [/\\mathbf\{([^{}]+)\}/g, '$1'],
];

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
};

function formatMathExpression(raw: string): string {
  let out = raw.trim();
  for (let pass = 0; pass < 2; pass++) {
    for (const [pattern, replacement] of LATEX_SYMBOLS) {
      out = out.replace(pattern, replacement);
    }
  }
  out = out.replace(/\^\{([0-9+\-ni]+)\}/g, (_, exp: string) =>
    exp
      .split('')
      .map((ch) => SUPERSCRIPTS[ch] || ch)
      .join('')
  );
  out = out.replace(/\^([0-9n])/g, (_, ch: string) => SUPERSCRIPTS[ch] || `^${ch}`);
  out = out.replace(/_\{([0-9+\-]+)\}/g, (_, sub: string) =>
    sub
      .split('')
      .map((ch) => SUBSCRIPTS[ch] || ch)
      .join('')
  );
  out = out.replace(/_([0-9])/g, (_, ch: string) => SUBSCRIPTS[ch] || `_${ch}`);
  return out;
}

function renderInlineNodes(text: string, keyPrefix: string): React.ReactNode[] {
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`|\$[^$\n]+\$|\\\([^)]+\\\)|\*[^*\n]+\*)/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}_b_${idx++}`} className="font-bold">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`${keyPrefix}_c_${idx++}`}
          dir="ltr"
          className="px-1.5 py-0.5 rounded-md bg-slate-900/10 dark:bg-white/10 font-mono text-[0.86em] break-all"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (
      (token.startsWith('$') && token.endsWith('$')) ||
      (token.startsWith('\\(') && token.endsWith('\\)'))
    ) {
      const inner = token.startsWith('$') ? token.slice(1, -1) : token.slice(2, -2);
      nodes.push(
        <span
          key={`${keyPrefix}_m_${idx++}`}
          dir="ltr"
          className="inline-block px-1.5 py-0.5 mx-0.5 rounded-md bg-[#725CFF]/10 dark:bg-[#725CFF]/20 text-[#5b43f1] dark:text-[#c7bdff] font-mono text-[0.92em]"
        >
          {formatMathExpression(inner)}
        </span>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={`${keyPrefix}_i_${idx++}`} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({
  code,
  lang,
  copyCodeLabel,
  copiedLabel,
}: {
  code: string;
  lang: string;
  copyCodeLabel: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div dir="ltr" className="my-2.5 rounded-xl overflow-hidden border border-slate-300/60 dark:border-slate-700/80 bg-[#0f1324] text-slate-100 text-xs shadow-sm">
      <div className="px-3 py-1.5 flex items-center justify-between bg-slate-900/90 border-b border-slate-800 text-[11px] text-slate-400">
        <span className="font-mono uppercase tracking-wider">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md hover:bg-slate-800 text-slate-300 transition-colors"
        >
          {copied ? <Check className="w-3 h-3 text-[#2ECC91]" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? copiedLabel : copyCodeLabel}</span>
        </button>
      </div>
      <pre className="p-3 overflow-x-auto font-mono leading-relaxed text-[12px]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

export function RichAcademicMessage({
  content,
  isUser = false,
  copyCodeLabel = 'Copy',
  copiedLabel = 'Copied',
}: RichAcademicMessageProps) {
  if (isUser) {
    return (
      <div dir="auto" className="text-sm leading-relaxed whitespace-pre-wrap break-words">
        {content}
      </div>
    );
  }

  // Split fenced code blocks and display math blocks first
  const segmentRegex = /(```[a-zA-Z0-9_+-]*\n[\s\S]*?```|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/g;
  const parts: Array<{ type: 'text' | 'code' | 'math'; value: string; lang?: string }> = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = segmentRegex.exec(content)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ type: 'text', value: content.slice(lastIdx, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('```')) {
      const firstNewline = raw.indexOf('\n');
      const lang = firstNewline > 3 ? raw.slice(3, firstNewline).trim() : '';
      const code = firstNewline >= 0 ? raw.slice(firstNewline + 1, -3).replace(/\n$/, '') : raw.slice(3, -3);
      parts.push({ type: 'code', value: code, lang });
    } else if (raw.startsWith('$$')) {
      parts.push({ type: 'math', value: raw.slice(2, -2) });
    } else if (raw.startsWith('\\[')) {
      parts.push({ type: 'math', value: raw.slice(2, -2) });
    }
    lastIdx = match.index + raw.length;
  }

  if (lastIdx < content.length) {
    parts.push({ type: 'text', value: content.slice(lastIdx) });
  }

  return (
    <div className="space-y-2 text-sm leading-relaxed break-words">
      {parts.map((part, pIdx) => {
        if (part.type === 'code') {
          return (
            <CodeBlock
              key={`seg_${pIdx}`}
              code={part.value}
              lang={part.lang || ''}
              copyCodeLabel={copyCodeLabel}
              copiedLabel={copiedLabel}
            />
          );
        }

        if (part.type === 'math') {
          return (
            <div
              key={`seg_${pIdx}`}
              dir="ltr"
              className="my-2 px-4 py-2.5 rounded-xl bg-[#725CFF]/10 dark:bg-[#725CFF]/18 border border-[#725CFF]/25 font-mono text-sm text-center text-slate-900 dark:text-indigo-100 overflow-x-auto"
            >
              {formatMathExpression(part.value)}
            </div>
          );
        }

        const lines = part.value.split('\n');
        const elements: React.ReactNode[] = [];
        let listItems: Array<{ ordered: boolean; text: string }> = [];

        const flushList = (flushKey: string) => {
          if (listItems.length === 0) return;
          const ordered = listItems[0].ordered;
          const Tag = ordered ? 'ol' : 'ul';
          elements.push(
            <Tag
              key={flushKey}
              dir="auto"
              className={`${ordered ? 'list-decimal' : 'list-disc'} ps-5 space-y-1 my-1.5`}
            >
              {listItems.map((item, li) => (
                <li key={`${flushKey}_li_${li}`}>{renderInlineNodes(item.text, `${flushKey}_${li}`)}</li>
              ))}
            </Tag>
          );
          listItems = [];
        };

        const parseTableRow = (rowLine: string): string[] => {
          const stripped = rowLine.trim().replace(/^\|/, '').replace(/\|$/, '');
          return stripped.split('|').map((cell) => cell.trim());
        };

        const isTableSeparator = (rowLine: string): boolean => {
          const trimmed = rowLine.trim();
          if (!trimmed.includes('|')) return false;
          const cells = parseTableRow(trimmed);
          return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
        };

        for (let lIdx = 0; lIdx < lines.length; lIdx++) {
          const line = lines[lIdx];
          const trimmed = line.trim();

          // Detect Markdown tables: header row + separator row
          if (
            trimmed.includes('|') &&
            lIdx + 1 < lines.length &&
            isTableSeparator(lines[lIdx + 1])
          ) {
            flushList(`l_${pIdx}_${lIdx}`);
            const headers = parseTableRow(trimmed);
            const rows: string[][] = [];
            let rIdx = lIdx + 2;
            while (rIdx < lines.length && lines[rIdx].trim().includes('|')) {
              const rowCells = parseTableRow(lines[rIdx]);
              if (rowCells.length > 0) rows.push(rowCells);
              rIdx++;
            }
            elements.push(
              <div
                key={`tbl_${pIdx}_${lIdx}`}
                dir="auto"
                className="my-2.5 w-full overflow-x-auto rounded-xl border border-slate-300/70 dark:border-slate-700/80 bg-white/60 dark:bg-slate-900/50"
              >
                <table className="w-full text-xs border-collapse text-start">
                  <thead>
                    <tr className="bg-[#725CFF]/10 dark:bg-[#725CFF]/20 border-b border-slate-300/70 dark:border-slate-700">
                      {headers.map((h, hi) => (
                        <th key={`th_${pIdx}_${lIdx}_${hi}`} dir="auto" className="px-3 py-2 font-bold whitespace-nowrap">
                          {renderInlineNodes(h, `th_${pIdx}_${lIdx}_${hi}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, ri) => (
                      <tr
                        key={`tr_${pIdx}_${lIdx}_${ri}`}
                        className="border-b last:border-b-0 border-slate-200/70 dark:border-slate-800"
                      >
                        {headers.map((_, ci) => (
                          <td key={`td_${pIdx}_${lIdx}_${ri}_${ci}`} dir="auto" className="px-3 py-2 align-top">
                            {renderInlineNodes(row[ci] ?? '', `td_${pIdx}_${lIdx}_${ri}_${ci}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
            lIdx = rIdx - 1;
            continue;
          }

          const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
          const orderedMatch = trimmed.match(/^\d+[.)]\s+(.+)$/);

          if (bulletMatch) {
            if (listItems.length > 0 && listItems[0].ordered) flushList(`l_${pIdx}_${lIdx}`);
            listItems.push({ ordered: false, text: bulletMatch[1] });
            continue;
          }
          if (orderedMatch) {
            if (listItems.length > 0 && !listItems[0].ordered) flushList(`l_${pIdx}_${lIdx}`);
            listItems.push({ ordered: true, text: orderedMatch[1] });
            continue;
          }

          flushList(`l_${pIdx}_${lIdx}`);

          if (!trimmed) {
            continue;
          }

          if (trimmed.startsWith('### ')) {
            elements.push(
              <h4 key={`h3_${pIdx}_${lIdx}`} dir="auto" className="text-sm font-bold text-[#725CFF] dark:text-[#a89aff] pt-1">
                {renderInlineNodes(trimmed.slice(4), `h3_${pIdx}_${lIdx}`)}
              </h4>
            );
          } else if (trimmed.startsWith('## ')) {
            elements.push(
              <h3 key={`h2_${pIdx}_${lIdx}`} dir="auto" className="text-base font-bold pt-1.5 border-b border-slate-200/60 dark:border-slate-700/50 pb-1">
                {renderInlineNodes(trimmed.slice(3), `h2_${pIdx}_${lIdx}`)}
              </h3>
            );
          } else if (trimmed.startsWith('# ')) {
            elements.push(
              <h2 key={`h1_${pIdx}_${lIdx}`} dir="auto" className="text-base font-extrabold pt-1.5">
                {renderInlineNodes(trimmed.slice(2), `h1_${pIdx}_${lIdx}`)}
              </h2>
            );
          } else if (trimmed.startsWith('> ')) {
            elements.push(
              <blockquote
                key={`bq_${pIdx}_${lIdx}`}
                dir="auto"
                className="border-s-3 border-[#23C6B7] ps-3 py-1 my-1 text-slate-700 dark:text-slate-300 bg-[#23C6B7]/5 rounded-e-lg"
              >
                {renderInlineNodes(trimmed.slice(2), `bq_${pIdx}_${lIdx}`)}
              </blockquote>
            );
          } else {
            elements.push(
              <p key={`p_${pIdx}_${lIdx}`} dir="auto" className="leading-relaxed">
                {renderInlineNodes(line, `p_${pIdx}_${lIdx}`)}
              </p>
            );
          }
        }

        flushList(`l_${pIdx}_end`);
        return <React.Fragment key={`seg_${pIdx}`}>{elements}</React.Fragment>;
      })}
    </div>
  );
}
