export type VaultTableAlignment = "left" | "center" | "right" | null;

export interface VaultGfmTable {
  readonly headers: ReadonlyArray<string>;
  readonly alignments: ReadonlyArray<VaultTableAlignment>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  let core = trimmed;
  if (core.startsWith("|")) core = core.slice(1);
  if (core.endsWith("|") && !core.endsWith("\\|")) core = core.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < core.length; i += 1) {
    const ch = core[i]!;
    if (ch === "\\" && i + 1 < core.length && core[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function isVaultTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  if (!cells || cells.length === 0) return false;
  return cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, "")));
}

function parseAlignment(cell: string): VaultTableAlignment {
  const clean = cell.replace(/\s+/g, "");
  const left = clean.startsWith(":");
  const right = clean.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

export function parseVaultGfmTable(source: string): VaultGfmTable | null {
  const lines = source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return null;
  const headerCells = splitTableRow(lines[0]!);
  const sepCells = splitTableRow(lines[1]!);
  if (!headerCells || !sepCells || headerCells.length === 0 || !isVaultTableSeparator(lines[1]!)) {
    return null;
  }
  if (headerCells.length !== sepCells.length) return null;

  const colCount = headerCells.length;
  const alignments = sepCells.map(parseAlignment);
  const rows: string[][] = [];
  for (let i = 2; i < lines.length; i += 1) {
    const parsed = splitTableRow(lines[i]!);
    if (!parsed) return null;
    const normalized = Array.from({ length: colCount }, (_, colIdx) => parsed[colIdx] ?? "");
    rows.push(normalized);
  }
  return {
    headers: headerCells,
    alignments,
    rows,
  };
}

function escapeTableCell(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function formatAlignmentCell(alignment: VaultTableAlignment): string {
  if (alignment === "center") return ":---:";
  if (alignment === "right") return "---:";
  if (alignment === "left") return ":---";
  return "---";
}

export function serializeVaultGfmTable(table: VaultGfmTable, newline = "\n"): string {
  const colCount = Math.max(1, table.headers.length);
  const headers = Array.from({ length: colCount }, (_, idx) => escapeTableCell(table.headers[idx] ?? ""));
  const seps = Array.from({ length: colCount }, (_, idx) =>
    formatAlignmentCell(table.alignments[idx] ?? null),
  );
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${seps.join(" | ")} |`,
    ...table.rows.map((row) => {
      const cells = Array.from({ length: colCount }, (_, idx) => escapeTableCell(row[idx] ?? ""));
      return `| ${cells.join(" | ")} |`;
    }),
  ];
  return lines.join(newline);
}

export function updateVaultTableCell(
  table: VaultGfmTable,
  rowIndex: number,
  colIndex: number,
  value: string,
): VaultGfmTable {
  if (rowIndex === -1) {
    return {
      ...table,
      headers: table.headers.map((cell, idx) => (idx === colIndex ? value : cell)),
    };
  }
  return {
    ...table,
    rows: table.rows.map((row, rIdx) =>
      rIdx === rowIndex ? row.map((cell, cIdx) => (cIdx === colIndex ? value : cell)) : row,
    ),
  };
}

export function addVaultTableRow(table: VaultGfmTable): VaultGfmTable {
  return {
    ...table,
    rows: [...table.rows, Array.from({ length: table.headers.length }, () => "")],
  };
}

export function removeVaultTableRow(table: VaultGfmTable, rowIndex: number): VaultGfmTable {
  if (table.rows.length <= 1) return table;
  return {
    ...table,
    rows: table.rows.filter((_, idx) => idx !== rowIndex),
  };
}

export function addVaultTableColumn(table: VaultGfmTable): VaultGfmTable {
  return {
    headers: [...table.headers, `列 ${table.headers.length + 1}`],
    alignments: [...table.alignments, null],
    rows: table.rows.map((row) => [...row, ""]),
  };
}

export function removeVaultTableColumn(table: VaultGfmTable, colIndex: number): VaultGfmTable {
  if (table.headers.length <= 1) return table;
  return {
    headers: table.headers.filter((_, idx) => idx !== colIndex),
    alignments: table.alignments.filter((_, idx) => idx !== colIndex),
    rows: table.rows.map((row) => row.filter((_, idx) => idx !== colIndex)),
  };
}
