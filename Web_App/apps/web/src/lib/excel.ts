import ExcelJS from 'exceljs';

export interface ExcelSheetSpec {
  name: string;
  rows: any[][];
  colWidths?: number[];
}

function triggerBrowserDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadWorkbookFromSheets(
  sheets: ExcelSheetSpec[],
  filename: string,
): Promise<void> {
  const wb = new ExcelJS.Workbook();
  for (const spec of sheets) {
    const ws = wb.addWorksheet(spec.name.slice(0, 31));
    spec.rows.forEach((row) => ws.addRow(row));
    if (spec.colWidths) {
      spec.colWidths.forEach((wch, idx) => {
        ws.getColumn(idx + 1).width = wch;
      });
    }
  }
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBrowserDownload(blob, filename);
}

export async function downloadSheetFromObjects(
  sheetName: string,
  objects: Record<string, any>[],
  filename: string,
): Promise<void> {
  const headers = objects.length > 0 ? Object.keys(objects[0]) : [];
  const rows: any[][] = headers.length > 0 ? [headers, ...objects.map((o) => headers.map((h) => o[h] ?? ''))] : [];
  await downloadWorkbookFromSheets([{ name: sheetName, rows }], filename);
}

function unwrapCellValue(val: ExcelJS.CellValue): any {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'object') return val;
  if (val instanceof Date) return val.toISOString();
  if ('result' in val && val.result !== undefined) return val.result;
  if ('text' in val && typeof (val as any).text === 'string') return (val as any).text;
  if ('richText' in val && Array.isArray((val as any).richText)) {
    return (val as any).richText.map((r: any) => r.text || '').join('');
  }
  return String(val);
}

export async function readFirstSheetAsArrays(buffer: ArrayBuffer): Promise<any[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];

  const rows: any[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const values = Array.isArray(row.values) ? row.values.slice(1) : [];
    rows.push(values.map(unwrapCellValue));
  });
  return rows;
}

export async function readFirstSheetAsObjects(
  buffer: ArrayBuffer,
): Promise<Record<string, any>[]> {
  const rows = await readFirstSheetAsArrays(buffer);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => String(h ?? '').trim());
  const result: Record<string, any>[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.every((v) => v === '' || v === null || v === undefined)) continue;
    const obj: Record<string, any> = {};
    headers.forEach((header, idx) => {
      if (header) {
        obj[header] = row[idx] !== undefined ? row[idx] : '';
      }
    });
    result.push(obj);
  }
  return result;
}
