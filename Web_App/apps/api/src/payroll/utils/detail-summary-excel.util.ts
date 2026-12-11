/**
 * Detail Summary Excel Generator (ExcelJS)
 *
 * Produces a 6-sheet workbook that mirrors the official HR salary register format:
 *   1. PAY_Sheet   – Full salary register with all earnings & deductions
 *   2. CTC Reco    – Cost-to-company reconciliation
 *   3. PT_Reco     – Professional Tax reconciliation
 *   4. PF_Reco     – Provident Fund reconciliation
 *   5. GROSS_Reco  – Month-over-month gross comparison
 *   6. NET_Reco    – Month-over-month net pay comparison
 */

import ExcelJS from 'exceljs';

export interface DetailSummaryEmployeeRow {
  slNo: number;
  code: string;
  name: string;
  doj: string; // DD/MM/YYYY
  jobType: string; // Permanent | Consultant
  department: string;
  designation: string;
  branch: string;
  bankAccountNo: string;
  resignedDate: string;
  relievedDate: string;
  ifscCode: string;
  uanNumber: string;
  workedDays: number;
  lopDays: number;
  rlopDays: number; // Recovered LOP (usually 0)
  basic: number;
  hra: number;
  conveyance: number;
  specialAllowance: number;
  otherAllowance: number;
  consultantFee: number;
  incentive: number;
  allowance: number; // misc allowance
  totalEarnings: number;
  providentFund: number; // employee PF deduction
  professionalTax: number;
  tds: number;
  totalDeductions: number;
  netPay: number;
  remarks: string;

  // CTC Reco extras
  costToCompany: number; // annual CTC
  fixedCtc: number;
  monthlyCtc: number;
  epfEmployer: number; // employer PF contribution
  fixedGross: number;
  proration: number; // prorated gross
  ctcDiff: number; // difference (should be 0)
  medicalInsurance: number;

  // For Month-over-month reco (GROSS & NET)
  prevMonthGross: number;
  prevMonthNet: number;
  grossDiff: number;
  netDiff: number;
  recoRemarks: string; // e.g. "LOP days in June"
}

export interface DetailSummaryData {
  companyName: string;
  monthLabel: string; // e.g. "Jun-2022"
  prevMonthLabel: string; // e.g. "May'22"
  currMonthLabel: string; // e.g. "June'22"
  employees: DetailSummaryEmployeeRow[];
  /** Employees who were part of the Pay Block FFS (full & final settlement) */
  ffEmployees: DetailSummaryEmployeeRow[];
}

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

function fmt(v: number | null | undefined): number | string {
  if (!v || v === 0) return '- 0';
  return v;
}

const TITLE_STYLE: Partial<ExcelJS.Style> = {
  font: { bold: true, size: 12, name: 'Arial' },
  alignment: { horizontal: 'center', vertical: 'middle' },
};

const HEADER_STYLE: Partial<ExcelJS.Style> = {
  font: { bold: true, size: 10, name: 'Arial' },
  alignment: { horizontal: 'center', vertical: 'middle', wrapText: true },
  fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC0C0C0' } },
  border: {
    top: { style: 'thin' },
    bottom: { style: 'thin' },
    left: { style: 'thin' },
    right: { style: 'thin' },
  },
};

const DATA_STYLE: Partial<ExcelJS.Style> = {
  font: { size: 9, name: 'Arial' },
  alignment: { horizontal: 'center', vertical: 'middle' },
  border: {
    top: { style: 'thin' },
    bottom: { style: 'thin' },
    left: { style: 'thin' },
    right: { style: 'thin' },
  },
};

const TOTAL_STYLE: Partial<ExcelJS.Style> = {
  font: { bold: true, size: 9, name: 'Arial' },
  alignment: { horizontal: 'center', vertical: 'middle' },
  fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF99' } },
  border: {
    top: { style: 'thin' },
    bottom: { style: 'double' },
    left: { style: 'thin' },
    right: { style: 'thin' },
  },
};

/** 0-indexed row & col helper mirroring the previous worksheet layout */
function setCell(
  ws: ExcelJS.Worksheet,
  colIndex: number,
  rowIndex: number,
  value: any,
  style?: Partial<ExcelJS.Style>,
) {
  const cell = ws.getCell(rowIndex + 1, colIndex + 1);
  cell.value = value;
  if (style) {
    cell.style = { ...style };
  }
}

function mergeRange(ws: ExcelJS.Worksheet, r1: number, c1: number, r2: number, c2: number) {
  ws.mergeCells(r1 + 1, c1 + 1, r2 + 1, c2 + 1);
}

function applyColWidths(ws: ExcelJS.Worksheet, widths: number[]) {
  widths.forEach((w, idx) => {
    ws.getColumn(idx + 1).width = w;
  });
}

// ─────────────────────────────────────────────────────────
// Sheet 1: PAY_Sheet
// ─────────────────────────────────────────────────────────

const PAY_COLS = [
  'Sl No.', 'Code', 'Name', 'DOJ', 'Job Type', 'Department', 'Designation', 'Branch',
  'Bank Ac No', 'Resigned Date', 'Relieved Date', 'IFSC Code', 'Employee UAN',
  'Emp Worked days', 'LOP Days', 'RLOP',
  'BASIC', 'HRA', 'Conveyance', 'Special Allowance', 'Other Allowance',
  'Consultant Fee', 'Incentive', 'Allowance',
  'Total Earnings',
  'Provident Fund', 'Profession Tax', 'TDS',
  'Total Deductions', 'NETPAY', 'Remarks',
];

function buildPaySheet(wb: ExcelJS.Workbook, data: DetailSummaryData) {
  const ws = wb.addWorksheet('PAY_Sheet');

  setCell(ws, 1, 0, data.companyName, TITLE_STYLE);
  mergeRange(ws, 0, 1, 0, PAY_COLS.length - 1);

  setCell(ws, 1, 1, `Salary Register for the month of : ${data.monthLabel}`, TITLE_STYLE);
  mergeRange(ws, 1, 1, 1, PAY_COLS.length - 1);

  PAY_COLS.forEach((col, ci) => setCell(ws, ci, 3, col, HEADER_STYLE));

  const buildPayRow = (emp: DetailSummaryEmployeeRow, rowIdx: number) => {
    const vals: any[] = [
      emp.slNo, emp.code, emp.name, emp.doj, emp.jobType,
      emp.department, emp.designation, emp.branch,
      emp.bankAccountNo, emp.resignedDate, emp.relievedDate,
      emp.ifscCode, emp.uanNumber,
      emp.workedDays, fmt(emp.lopDays), fmt(emp.rlopDays),
      fmt(emp.basic), fmt(emp.hra), fmt(emp.conveyance),
      fmt(emp.specialAllowance), fmt(emp.otherAllowance),
      fmt(emp.consultantFee), fmt(emp.incentive), fmt(emp.allowance),
      emp.totalEarnings,
      fmt(emp.providentFund), fmt(emp.professionalTax), fmt(emp.tds),
      emp.totalDeductions, emp.netPay,
      emp.remarks || '',
    ];
    vals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, DATA_STYLE));
  };

  let rowIdx = 4;
  data.employees.forEach((emp) => {
    buildPayRow(emp, rowIdx++);
  });

  const mainTotals: any[] = [
    '', '', ' Total', '', '', '', '', '', '', '', '', '', '',
    '', '', '',
    data.employees.reduce((s, e) => s + e.basic, 0),
    data.employees.reduce((s, e) => s + e.hra, 0),
    data.employees.reduce((s, e) => s + e.conveyance, 0),
    data.employees.reduce((s, e) => s + e.specialAllowance, 0),
    data.employees.reduce((s, e) => s + e.otherAllowance, 0),
    data.employees.reduce((s, e) => s + e.consultantFee, 0),
    data.employees.reduce((s, e) => s + e.incentive, 0),
    data.employees.reduce((s, e) => s + e.allowance, 0),
    data.employees.reduce((s, e) => s + e.totalEarnings, 0),
    data.employees.reduce((s, e) => s + e.providentFund, 0),
    data.employees.reduce((s, e) => s + e.professionalTax, 0),
    data.employees.reduce((s, e) => s + e.tds, 0),
    data.employees.reduce((s, e) => s + e.totalDeductions, 0),
    data.employees.reduce((s, e) => s + e.netPay, 0),
    '',
  ];
  mainTotals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));
  rowIdx++;

  // Pay Block FFS
  rowIdx++;
  setCell(ws, 1, rowIdx, 'Pay Block FFS', TITLE_STYLE);
  mergeRange(ws, rowIdx, 1, rowIdx, PAY_COLS.length - 1);
  rowIdx += 2;

  PAY_COLS.forEach((col, ci) => setCell(ws, ci, rowIdx, col, HEADER_STYLE));
  rowIdx++;

  if (data.ffEmployees.length > 0) {
    data.ffEmployees.forEach((emp) => buildPayRow(emp, rowIdx++));
  } else {
    Array(PAY_COLS.length)
      .fill('')
      .forEach((v, ci) => setCell(ws, ci, rowIdx, v, DATA_STYLE));
    rowIdx++;
  }

  const ffsTotals: any[] = [
    '', '', 'Total', '', '', '', '', '', '', '', '', '', '',
    '', '', '',
    data.ffEmployees.reduce((s, e) => s + e.basic, 0),
    data.ffEmployees.reduce((s, e) => s + e.hra, 0),
    data.ffEmployees.reduce((s, e) => s + e.conveyance, 0),
    data.ffEmployees.reduce((s, e) => s + e.specialAllowance, 0),
    data.ffEmployees.reduce((s, e) => s + e.otherAllowance, 0),
    data.ffEmployees.reduce((s, e) => s + e.consultantFee, 0),
    data.ffEmployees.reduce((s, e) => s + e.incentive, 0),
    data.ffEmployees.reduce((s, e) => s + e.allowance, 0),
    data.ffEmployees.reduce((s, e) => s + e.totalEarnings, 0),
    data.ffEmployees.reduce((s, e) => s + e.providentFund, 0),
    data.ffEmployees.reduce((s, e) => s + e.professionalTax, 0),
    data.ffEmployees.reduce((s, e) => s + e.tds, 0),
    data.ffEmployees.reduce((s, e) => s + e.totalDeductions, 0),
    data.ffEmployees.reduce((s, e) => s + e.netPay, 0),
    '',
  ];
  ffsTotals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));
  rowIdx += 2;

  // Grand Total
  const allEmps = [...data.employees, ...data.ffEmployees];
  setCell(ws, 1, rowIdx, 'Grand Total', { font: { bold: true, size: 10, name: 'Arial' } });
  const grandTotals: any[] = [
    '', '', '', '', '', '', '', '', '', '', '', '', '',
    '', '', '',
    allEmps.reduce((s, e) => s + e.basic, 0),
    allEmps.reduce((s, e) => s + e.hra, 0),
    allEmps.reduce((s, e) => s + e.conveyance, 0),
    allEmps.reduce((s, e) => s + e.specialAllowance, 0),
    allEmps.reduce((s, e) => s + e.otherAllowance, 0),
    allEmps.reduce((s, e) => s + e.consultantFee, 0),
    allEmps.reduce((s, e) => s + e.incentive, 0),
    allEmps.reduce((s, e) => s + e.allowance, 0),
    allEmps.reduce((s, e) => s + e.totalEarnings, 0),
    allEmps.reduce((s, e) => s + e.providentFund, 0),
    allEmps.reduce((s, e) => s + e.professionalTax, 0),
    allEmps.reduce((s, e) => s + e.tds, 0),
    allEmps.reduce((s, e) => s + e.totalDeductions, 0),
    allEmps.reduce((s, e) => s + e.netPay, 0),
    '',
  ];
  grandTotals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));

  applyColWidths(ws, [
    5, 8, 22, 11, 11, 16, 20, 12,
    18, 12, 12, 13, 15, 13, 9, 7,
    10, 10, 11, 15, 14, 13, 10, 10,
    13, 13, 13, 10, 14, 10, 18,
  ]);
  ws.getRow(1).height = 18;
  ws.getRow(2).height = 18;
  ws.getRow(3).height = 6;
  ws.getRow(4).height = 40;
}

// ─────────────────────────────────────────────────────────
// Sheet 2: CTC Reco
// ─────────────────────────────────────────────────────────

const CTC_COLS = [
  'Code', 'Code', 'Name', 'Emp Worked days',
  'Cost to company', 'VP', 'Fixed CTC', 'Monthly Cost to company',
  'Consultant fee', 'Stipend', 'Medical Insurance', 'Provident fund Employer',
  'Fixed Gross', 'Proration', 'Total Earnings', 'Dif',
  'Incentive', 'Allowance', 'Diff', 'Remarks',
];

function buildCtcSheet(wb: ExcelJS.Workbook, data: DetailSummaryData) {
  const ws = wb.addWorksheet('CTC Reco');

  setCell(ws, 1, 0, data.companyName, TITLE_STYLE);
  mergeRange(ws, 0, 1, 0, CTC_COLS.length - 1);
  setCell(ws, 1, 1, 'CTC Reco', TITLE_STYLE);
  mergeRange(ws, 1, 1, 1, CTC_COLS.length - 1);

  CTC_COLS.forEach((col, ci) => setCell(ws, ci, 3, col, HEADER_STYLE));

  const allEmps = [...data.employees, ...data.ffEmployees];
  let rowIdx = 4;
  allEmps.forEach((emp, i) => {
    const vals: any[] = [
      i + 1,
      emp.code,
      emp.name,
      emp.workedDays,
      fmt(emp.costToCompany),
      '- 0',
      fmt(emp.fixedCtc),
      fmt(emp.monthlyCtc),
      fmt(emp.consultantFee),
      '- 0',
      fmt(emp.medicalInsurance),
      fmt(emp.epfEmployer),
      fmt(emp.fixedGross),
      fmt(emp.proration),
      fmt(emp.totalEarnings),
      fmt(emp.ctcDiff),
      fmt(emp.incentive),
      fmt(emp.allowance),
      fmt(emp.ctcDiff),
      emp.remarks || '',
    ];
    vals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, DATA_STYLE));
    rowIdx++;
  });

  const totals: any[] = [
    '', '', '', 'Total',
    allEmps.reduce((s, e) => s + e.costToCompany, 0),
    '- 0',
    allEmps.reduce((s, e) => s + e.fixedCtc, 0),
    allEmps.reduce((s, e) => s + e.monthlyCtc, 0),
    '- 0', '- 0',
    allEmps.reduce((s, e) => s + e.medicalInsurance, 0),
    allEmps.reduce((s, e) => s + e.epfEmployer, 0),
    allEmps.reduce((s, e) => s + e.fixedGross, 0),
    allEmps.reduce((s, e) => s + e.proration, 0),
    allEmps.reduce((s, e) => s + e.totalEarnings, 0),
    allEmps.reduce((s, e) => s + e.ctcDiff, 0),
    allEmps.reduce((s, e) => s + e.incentive, 0),
    allEmps.reduce((s, e) => s + e.allowance, 0),
    '- 0', '',
  ];
  totals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));

  applyColWidths(ws, [
    5, 8, 24, 14, 15, 8, 12, 20, 14, 10, 17, 20, 12, 10, 14, 8, 10, 10, 8, 20,
  ]);
}

// ─────────────────────────────────────────────────────────
// Sheet 3: PT_Reco
// ─────────────────────────────────────────────────────────

const PT_COLS = ['Sl No.', 'Code', 'Name', 'Total Earnings', 'PT calculation', 'As per sheet', 'Diff', 'Remarks'];

function getPtCalculation(totalEarnings: number): number {
  if (totalEarnings <= 0) return 0;
  if (totalEarnings <= 14999) return 0;
  if (totalEarnings <= 19999) return 150;
  return 200;
}

function buildPtSheet(wb: ExcelJS.Workbook, data: DetailSummaryData) {
  const ws = wb.addWorksheet('PT_Reco');

  setCell(ws, 1, 0, data.companyName, TITLE_STYLE);
  mergeRange(ws, 0, 1, 0, PT_COLS.length - 1);
  setCell(ws, 1, 1, 'PT Reco', TITLE_STYLE);
  mergeRange(ws, 1, 1, 1, PT_COLS.length - 1);

  PT_COLS.forEach((col, ci) => setCell(ws, ci, 3, col, HEADER_STYLE));

  const allEmps = [...data.employees, ...data.ffEmployees];
  let rowIdx = 4;
  allEmps.forEach((emp, i) => {
    const ptCalc = getPtCalculation(emp.totalEarnings);
    const ptAsPerSheet = emp.jobType === 'Consultant' ? 0 : emp.professionalTax;
    const ptDiff = ptCalc - ptAsPerSheet;
    const ptRemarks = emp.jobType === 'Consultant' ? 'No PT for consultant' : '';

    const vals: any[] = [
      i + 1, emp.code, emp.name,
      emp.totalEarnings,
      ptCalc || '- 0',
      ptAsPerSheet || '- 0',
      ptDiff || '- 0',
      ptRemarks,
    ];
    vals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, DATA_STYLE));
    rowIdx++;
  });

  const totalPtCalc = allEmps.reduce((s, e) => s + getPtCalculation(e.totalEarnings), 0);
  const totalPtSheet = allEmps.reduce((s, e) => s + (e.jobType === 'Consultant' ? 0 : e.professionalTax), 0);
  const totalDiff = totalPtCalc - totalPtSheet;

  const totals: any[] = [
    '', '', 'Total',
    allEmps.reduce((s, e) => s + e.totalEarnings, 0),
    totalPtCalc || '- 0',
    totalPtSheet || '- 0',
    totalDiff || '- 0',
    '',
  ];
  totals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));

  applyColWidths(ws, [6, 8, 26, 14, 14, 12, 8, 22]);
}

// ─────────────────────────────────────────────────────────
// Sheet 4: PF_Reco
// ─────────────────────────────────────────────────────────

const PF_COLS = [
  'Sl No.', 'Code', 'Name', 'Emp worked days',
  'Basic+spl+other all+con', ' Arrears', ' Recovery',
  'PF Wage', 'PF Calculation wage',
  'Provident Fund', 'Provident Fund Recovery', 'Provident Fund Arrears',
  'Total PF', 'As per sheet', 'As per sheet arrears', 'Diff', 'Remarks',
];

const PF_WAGE_CEILING = 15000;

function buildPfSheet(wb: ExcelJS.Workbook, data: DetailSummaryData) {
  const ws = wb.addWorksheet('PF_Reco');

  setCell(ws, 1, 0, data.companyName, TITLE_STYLE);
  mergeRange(ws, 0, 1, 0, PF_COLS.length - 1);
  setCell(ws, 1, 1, 'PF Reco', TITLE_STYLE);
  mergeRange(ws, 1, 1, 1, PF_COLS.length - 1);

  PF_COLS.forEach((col, ci) => setCell(ws, ci, 3, col, HEADER_STYLE));

  const allEmps = [...data.employees, ...data.ffEmployees];
  let rowIdx = 4;
  allEmps.forEach((emp, i) => {
    const pfBase = emp.basic + emp.specialAllowance + emp.otherAllowance + emp.consultantFee;
    const pfWage = pfBase;
    const pfCalcWage = Math.min(pfWage, PF_WAGE_CEILING);
    const pfCalc = emp.jobType === 'Consultant' ? 0 : Math.round(pfCalcWage * 0.12);
    const totalPf = pfCalc;
    const diff = totalPf - emp.providentFund;

    const vals: any[] = [
      i + 1, emp.code, emp.name,
      emp.workedDays,
      pfBase || '- 0',
      '- 0', '- 0',
      pfWage || '- 0',
      pfCalcWage || '- 0',
      pfCalc || '- 0',
      '- 0', '- 0',
      totalPf || '- 0',
      emp.providentFund || '- 0',
      '- 0',
      diff || '- 0',
      emp.remarks || '',
    ];
    vals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, DATA_STYLE));
    rowIdx++;
  });

  const totalPfBase = allEmps.reduce((s, e) => s + e.basic + e.specialAllowance + e.otherAllowance + e.consultantFee, 0);
  const totalPfCalcWage = allEmps.reduce((s, e) => s + Math.min(e.basic + e.specialAllowance + e.otherAllowance + e.consultantFee, PF_WAGE_CEILING), 0);
  const totalPfCalc = allEmps.reduce((s, e) => {
    if (e.jobType === 'Consultant') return s;
    const pfBase2 = e.basic + e.specialAllowance + e.otherAllowance + e.consultantFee;
    return s + Math.round(Math.min(pfBase2, PF_WAGE_CEILING) * 0.12);
  }, 0);
  const totalPfSheet = allEmps.reduce((s, e) => s + e.providentFund, 0);

  const totals: any[] = [
    '', '', '', '',
    totalPfBase || '- 0',
    '- 0', '- 0',
    totalPfBase || '- 0',
    totalPfCalcWage || '- 0',
    totalPfCalc || '- 0',
    '- 0', '- 0',
    totalPfCalc || '- 0',
    totalPfSheet || '- 0',
    '- 0',
    (totalPfCalc - totalPfSheet) || '- 0',
    '',
  ];
  totals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));

  applyColWidths(ws, [
    6, 8, 24, 14, 22, 10, 10, 10, 18, 14, 22, 20, 10, 12, 18, 8, 14,
  ]);
}

// ─────────────────────────────────────────────────────────
// Sheet 5: GROSS_Reco & Sheet 6: NET_Reco
// ─────────────────────────────────────────────────────────

function buildRecoComparisonSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  title: string,
  data: DetailSummaryData,
  getValues: (emp: DetailSummaryEmployeeRow) => { prev: number; curr: number; diff: number },
) {
  const ws = wb.addWorksheet(sheetName);
  const cols = ['Sl No.', 'Code', 'Name', data.prevMonthLabel, data.currMonthLabel, 'Diff', 'Remarks'];

  setCell(ws, 1, 0, data.companyName, TITLE_STYLE);
  mergeRange(ws, 0, 1, 0, cols.length - 1);
  setCell(ws, 1, 1, title, TITLE_STYLE);
  mergeRange(ws, 1, 1, 1, cols.length - 1);

  cols.forEach((col, ci) => setCell(ws, ci, 3, col, HEADER_STYLE));

  const allEmps = [...data.employees, ...data.ffEmployees];
  let rowIdx = 4;
  let sumPrev = 0;
  let sumCurr = 0;
  let sumDiff = 0;

  allEmps.forEach((emp, i) => {
    const { prev, curr, diff } = getValues(emp);
    sumPrev += prev;
    sumCurr += curr;
    sumDiff += diff;
    const vals: any[] = [
      i + 1, emp.code, emp.name,
      prev || '- 0',
      curr,
      diff || '- 0',
      emp.recoRemarks || '',
    ];
    vals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, DATA_STYLE));
    rowIdx++;
  });

  const totals: any[] = ['', '', 'Total', sumPrev, sumCurr, sumDiff, ''];
  totals.forEach((v, ci) => setCell(ws, ci, rowIdx, v, TOTAL_STYLE));

  applyColWidths(ws, [6, 8, 26, 12, 12, 8, 22]);
}

// ─────────────────────────────────────────────────────────
// Main export function
// ─────────────────────────────────────────────────────────

/**
 * Generates the complete 6-sheet Detail Summary workbook as a Buffer.
 */
export async function generateDetailSummaryExcel(data: DetailSummaryData): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();

  buildPaySheet(wb, data);
  buildCtcSheet(wb, data);
  buildPtSheet(wb, data);
  buildPfSheet(wb, data);
  buildRecoComparisonSheet(wb, 'GROSS_Reco', 'Gross Reco', data, (emp) => ({
    prev: emp.prevMonthGross || 0,
    curr: emp.totalEarnings,
    diff: emp.grossDiff || 0,
  }));
  buildRecoComparisonSheet(wb, 'NET_Reco', 'Net Reco', data, (emp) => ({
    prev: emp.prevMonthNet || 0,
    curr: emp.netPay,
    diff: emp.netDiff || 0,
  }));

  const arrayBuffer = await wb.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}
