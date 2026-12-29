/**
 * A `report` as an Excel workbook: the rows on screen, made in the browser from
 * the answer the action gave, so it says nothing the reader does not see.
 */
import type { ReportAnswer, ReportField } from '@zveltio/sdk/view';
import type { XlsxCell, XlsxColumn, XlsxSheet } from '@zveltio/sdk/xlsx';
import { cellText, isBlank } from './labels.js';

/** The longest text a cell may hold (`XLSX_MAX_TEXT`, which would bring the writer in with it). */
const MAX_TEXT = 32_767;

/** A column with its title on screen and the collection field it stands for. */
export interface ReportColumn {
  column: ReportField;
  title: string;
  field?: { type?: unknown; options?: unknown; translations?: unknown };
}

function cellOf({ column, field }: ReportColumn, value: unknown, locale?: string): XlsxCell {
  if (isBlank(value) || value === '') return null;
  if (column.format === 'date') {
    // An instant is a day only where the reader is, so it goes as the text on screen.
    if (/^\d{4}-\d\d-\d\d$/.test(String(value))) return { date: String(value) };
    return cellText({ type: 'date' }, value, locale);
  }
  if (column.format !== undefined) {
    const n = Number(value);
    if (Number.isFinite(n)) return column.format === 'percent' ? Number((n * 100).toFixed(6)) : n;
  }
  if (typeof value === 'number') return value;
  // An account's code is digits and still a text; a choice goes by its label.
  if (typeof value !== 'string' || field) {
    const shown = cellText(field ?? {}, value, locale);
    if (typeof value !== 'string' || !shown.endsWith('…')) return shown.slice(0, MAX_TEXT);
  }
  return value.slice(0, MAX_TEXT);
}

/** A sheet's name: 31 characters at most, none of those a workbook refuses. */
const sheetName = (s: string) =>
  s
    .replace(/[[\]:*?/\\]/g, ' ')
    .replace(/^'+|'+$/g, '')
    .trim()
    .slice(0, 31) || '1';

const titleOf = ({ column, title }: ReportColumn) =>
  column.format === 'percent' ? `${title} (%)` : title;

/** The rows as one table, a heading's value in every row under it, so they filter and add up; the totals apart. */
export function reportSheets(
  answer: ReportAnswer,
  columns: ReportColumn[],
  summary: ReportColumn[],
  names: { report: string; totals: string },
  locale?: string,
): XlsxSheet[] {
  const width = (c: ReportColumn, cells: XlsxCell[]) =>
    Math.min(
      60,
      Math.max(
        12,
        titleOf(c).length + 4,
        ...cells.slice(0, 200).map((v) => (typeof v === 'string' ? v.length + 2 : 0)),
      ),
    );
  const rows = answer.rows.map((r) => columns.map((c) => cellOf(c, r[c.column.field], locale)));
  const report = sheetName(names.report);
  const totals = sheetName(names.totals);
  return [
    {
      name: report,
      columns: columns.map((c, i): XlsxColumn => {
        const w = width(
          c,
          rows.map((r) => r[i] as XlsxCell),
        );
        return c.column.format === 'money' ? [titleOf(c), w, 'amount'] : [titleOf(c), w];
      }),
      rows,
    },
    ...(summary.length > 0
      ? [
          {
            // Two sheets of one name make a workbook a program refuses.
            name:
              totals.toLowerCase() === report.toLowerCase() ? `${totals.slice(0, 29)} 2` : totals,
            columns: summary.map(
              (c): XlsxColumn =>
                c.column.format === 'money'
                  ? [titleOf(c), width(c, []), 'amount']
                  : [titleOf(c), width(c, [])],
            ),
            rows: [summary.map((c) => cellOf(c, answer.totals[c.column.field], locale))],
          },
        ]
      : []),
  ];
}

/** Makes the workbook and hands it to the browser as a download. The writer is loaded here, when asked for. */
export async function saveWorkbook(sheets: XlsxSheet[], name: string, on: string): Promise<void> {
  const { writeXlsx } = await import('@zveltio/sdk/xlsx');
  const bytes = await writeXlsx(sheets, on);
  const url = URL.createObjectURL(
    new Blob([bytes as Uint8Array<ArrayBuffer>], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name.replace(/[^\p{L}\p{N}._-]+/gu, ' ').trim() || 'report'} ${on}.xlsx`;
  a.click();
  // Some browsers read the address only after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
