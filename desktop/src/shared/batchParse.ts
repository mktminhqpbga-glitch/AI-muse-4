import { BATCH_MAX_JOBS, REPEAT_MAX, REPEAT_MIN } from "./constants";
import { formatNumber } from "./format";
import { capKey } from "./scheduler";
import type { BatchRow, CapabilityKey, JobKind, JobMode } from "./types";
import { validatePrompt } from "./validate";

// R11 — .txt: one prompt per line, blank skipped, '#' comments. .csv: header prompt,kind,mode,reference,repeat.

export interface ParseOptions {
  defaults: { kind: JobKind; mode: JobMode; repeat: number };
  fileExists: (p: string) => boolean;
  capabilities: Record<CapabilityKey, boolean>;
}

export interface ParseResult {
  rows: BatchRow[];
  validCount: number;
  errorCount: number;
  totalJobs: number; // valid rows × repeat
  batchError: string | null;
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const t = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') {
        if (t[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function looksLikeCsv(text: string, fileName?: string): boolean {
  if (fileName) return fileName.toLowerCase().endsWith(".csv");
  const first = text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0]?.toLowerCase() ?? "";
  return /^"?prompt"?\s*(,|$)/.test(first);
}

const missingReference = "Chế độ “Từ ảnh” cần đường dẫn ảnh tham chiếu";
const referenceNotFound = "Không tìm thấy ảnh tham chiếu";
const multipleReferences = "Mỗi dòng chỉ nhận một ảnh tham chiếu";
const unsupportedMode = "Chế độ chưa hỗ trợ trên phiên bản Muse hiện tại";

function unquotePath(path: string): string {
  return path.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)'|\x60([\s\S]*)\x60|<([\s\S]*)>)$/, (_match, double, single, code, angle) => double ?? single ?? code ?? angle);
}

/** In a prompt, use a separate reference line so a mention in the prose never opens a local file. */
function referenceLine(line: string): string | null {
  const marked = /^(?:reference|ảnh tham chiếu)\s*:\s*(.+)$/i.exec(line.trim());
  if (marked) return unquotePath(marked[1]) || null;
  const path = unquotePath(line);
  return /^(?:file:\/\/|~?[\/]|[a-z]:[\\/]|\\\\)/i.test(path) && !path.startsWith("//") && /\.(?:png|jpe?g|webp)$/i.test(path) ? path : null;
}

function validateRow(row: BatchRow, opts: Pick<ParseOptions, "fileExists" | "capabilities">, waitsForFirstImage = false): BatchRow {
  const p = validatePrompt(row.prompt);
  let error: string | null = null;
  if (!row.prompt.trim()) error = "Thiếu prompt";
  else if (!p.ok) error = p.reason;
  else if (row.repeat < REPEAT_MIN || row.repeat > REPEAT_MAX || !Number.isInteger(row.repeat)) error = `Số lần lặp phải từ ${REPEAT_MIN} đến ${REPEAT_MAX}`;
  else if (row.mode === "reference" && !row.reference && !waitsForFirstImage) error = missingReference;
  else if (row.reference && !opts.fileExists(row.reference)) error = referenceNotFound;
  else if (!opts.capabilities[capKey(row.kind, row.mode)]) error = unsupportedMode;
  return { ...row, prompt: p.ok ? p.value : row.prompt.trim(), error };
}

export function canAddBatchReference(row: BatchRow): boolean {
  return (!row.reference && (!row.error || row.error === missingReference)) || row.error === referenceNotFound;
}

export function canPickBatchReference(row: BatchRow): boolean {
  return !row.error || canAddBatchReference(row) || row.error === multipleReferences;
}

export function addBatchReference(rows: BatchRow[], reference: string, opts: Pick<ParseOptions, "fileExists" | "capabilities">, choice?: { name: string; line?: number }): BatchRow[] {
  const fillReferenceRows = rows.some((row) => row.mode === "reference" && canAddBatchReference(row));
  return rows.map((row) => {
    const applies = choice?.line === undefined
      ? canAddBatchReference(row) && (!fillReferenceRows || row.mode === "reference")
      : row.line === choice.line && canPickBatchReference(row);
    return applies ? validateRow({ ...row, mode: "reference", reference, referenceName: choice?.name }, opts) : row;
  });
}

export function parseBatchText(text: string, opts: ParseOptions, fileName?: string): ParseResult {
  const rows: BatchRow[] = [];
  if (looksLikeCsv(text, fileName)) {
    const table = parseCsv(text);
    const header = (table.shift() ?? []).map((h) => h.trim().toLowerCase());
    const idx = (n: string) => header.indexOf(n);
    if (idx("prompt") < 0) {
      return { rows: [], validCount: 0, errorCount: 0, totalJobs: 0, batchError: "Tệp CSV cần cột “prompt” ở dòng tiêu đề" };
    }
    table.forEach((cells, i) => {
      const get = (n: string) => (idx(n) >= 0 ? (cells[idx(n)] ?? "").trim() : "");
      const kindRaw = get("kind").toLowerCase();
      const modeRaw = get("mode").toLowerCase();
      const repeatRaw = get("repeat");
      const kind: JobKind = kindRaw === "video" ? "video" : kindRaw === "image" || !kindRaw ? (kindRaw ? "image" : opts.defaults.kind) : opts.defaults.kind;
      const paths = new Set<string>();
      const column = unquotePath(get("reference"));
      if (column) paths.add(column);
      const prompt = get("prompt").split(/\r?\n/).filter((line) => {
        const ref = referenceLine(line);
        if (!ref) return true;
        paths.add(ref);
        return false;
      }).join("\n");
      const ref = paths.values().next().value ?? null;
      const mode: JobMode = ref || modeRaw === "reference" ? "reference" : modeRaw === "text" ? "text" : opts.defaults.mode;
      let row: BatchRow = {
        line: i + 2,
        prompt,
        kind,
        mode,
        reference: ref,
        repeat: repeatRaw ? Number(repeatRaw) : opts.defaults.repeat,
        error: null,
      };
      if (kindRaw && kindRaw !== "image" && kindRaw !== "video") row = { ...row, error: "Cột kind chỉ nhận image hoặc video" };
      else if (modeRaw && modeRaw !== "text" && modeRaw !== "reference") row = { ...row, error: "Cột mode chỉ nhận text hoặc reference" };
      else if (paths.size > 1) row.error = multipleReferences;
      else row = validateRow(row, opts);
      if (!Number.isSafeInteger(row.repeat)) row.repeat = opts.defaults.repeat; // Keep the row's error while letting the draft save.
      rows.push(row);
    });
  } else {
    text
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .forEach((raw, i) => {
        const line = raw.trim();
        if (!line || line.startsWith("#")) return;
        const reference = referenceLine(line);
        if (reference) {
          const previous = rows.at(-1);
          if (previous?.prompt) {
            if (previous.error === multipleReferences || (previous.reference && previous.reference !== reference)) previous.error = multipleReferences;
            else rows[rows.length - 1] = validateRow({ ...previous, mode: "reference", reference }, opts);
            return;
          }
        }
        rows.push(validateRow({ line: i + 1, prompt: reference ? "" : line, kind: opts.defaults.kind, mode: opts.defaults.mode, reference, repeat: opts.defaults.repeat, error: null }, opts));
      });
  }
  return summarize(rows);
}

export function summarize(rows: BatchRow[]): ParseResult {
  const valid = rows.filter((r) => !r.error);
  const totalJobs = valid.reduce((s, r) => s + r.repeat, 0);
  const batchError = totalJobs > BATCH_MAX_JOBS ? `Tối đa ${formatNumber(BATCH_MAX_JOBS)} lượt/lô (đang là ${formatNumber(totalJobs)})` : null;
  return { rows, validCount: valid.length, errorCount: rows.length - valid.length, totalJobs, batchError };
}

/** The preview and execution use the same plan. An explicit attachment on a later row still wins. */
export function planBatch(rows: BatchRow[], useFirstImage: boolean, capabilities: ParseOptions["capabilities"]) {
  const followers = new Set<BatchRow>();
  if (!useFirstImage || !rows.length) return { ...summarize(rows), source: null, followers };
  const opts = { fileExists: () => true, capabilities }; // Explicit files already carry the validation from import.
  const planned = rows.map((row, index) => {
    const first = index === 0;
    if (!first && row.reference) return row;
    const updated: BatchRow = first
      ? { ...row, kind: "image", mode: row.reference ? "reference" : "text", repeat: 1 }
      : { ...row, mode: "reference" };
    const checked = !row.error || row.error === missingReference || row.error === unsupportedMode ? validateRow(updated, opts, !first) : updated;
    if (!first && !checked.error) followers.add(checked);
    return checked;
  });
  const source = planned[0];
  const summary = summarize(planned);
  const batchError = summary.batchError ?? (source.error ? "Sửa dòng đầu để tạo ảnh tham chiếu" : !followers.size ? "Cần ít nhất một dòng dùng ảnh từ dòng đầu" : null);
  return { ...summary, batchError, source, followers };
}

/** Filter using the displayed plan, preserving original modes and repeats when the switch is turned off. */
export function validDraftRows(rows: BatchRow[], plan: ParseResult): BatchRow[] {
  return rows.filter((_, index) => plan.rows[index]?.error === null);
}

export const CSV_SAMPLE = 'prompt,kind,mode,reference,repeat\n"Một tách cà phê trên bàn gỗ, ánh sáng buổi sáng",image,text,,2\n"Làm cho chiếc cốc màu xanh lá nhạt",image,reference,C:\\Anh\\coc.jpg,1\n"Hơi nước bốc lên chậm, máy quay đứng yên",video,reference,C:\\Anh\\coc.jpg,1\n';
