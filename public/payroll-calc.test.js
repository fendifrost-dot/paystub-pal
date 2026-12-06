import { test } from "node:test";
import assert from "node:assert/strict";
import "./payroll-calc.js";

const calc = globalThis.PaystubCalc;

function period(overrides) {
  const earningInputs = {};
  calc.earningsCatalog.forEach(function (item) { earningInputs[item.id] = 0; });
  const input = Object.assign({
    corporate: true,
    hourlyRate: 30.99,
    regularHours: 80,
    overtimeHours: 0,
    otMultiplier: 1.5,
    earningInputs: earningInputs,
    deductionSettings: calc.defaultDeductionSettings(),
    priorDeductions: {},
    federalRate: 12,
    additionalFederal: 0,
    federalAllowances: 0,
    stateExemptions: 0,
    federalExempt: false,
    stateExempt: false,
    ssExempt: false,
    medicareExempt: false,
    stateRate: 4.95,
    year: 2026,
    ytdFicaWagesBefore: 0,
    pretaxLump: 0,
    posttaxLump: 0
  }, overrides || {});
  if (overrides && overrides.earningInputs) {
    input.earningInputs = Object.assign(earningInputs, overrides.earningInputs);
  }
  if (overrides && overrides.deductionSettings) {
    input.deductionSettings = Object.assign(calc.defaultDeductionSettings(), overrides.deductionSettings);
  }
  return calc.computePeriod(input);
}

test("every earnings line is named and hour lines pay at the hourly rate", function () {
  const labels = calc.earningsCatalog.map(function (item) { return item.label; });
  assert.deepEqual(labels, [
    "STD EARNINGS",
    "STD EARN-TXBL",
    "REST BTWN SHFT",
    "NONEARNDPWRPMT",
    "OVERTIME/INCT",
    "PROT PTO USED",
    "SCHDCNG ADDPAY",
    "INCTV HRLY",
    "PTO PAY",
    "CO STK CONT",
    "SCHED CHANGE"
  ]);

  const result = period({
    overtimeHours: 2,
    earningInputs: {
      stdEarn: 100,
      stdTxbl: 40,
      restShift: 10,
      nonEarn: 0.12,
      otInct: 5,
      protPto: 1.84,
      schedAdd: 8,
      inctHrly: 12,
      ptoPay: 4,
      stkEarn: 0.75,
      schedChg: 1
    }
  });

  const byId = {};
  result.corporateEarnings.forEach(function (line) { byId[line.id] = line; });
  assert.equal(result.regularPay, 2479.2);
  assert.equal(result.overtimePay, calc.cents(2 * 30.99 * 1.5));
  assert.equal(byId.protPto.amount, calc.cents(1.84 * 30.99));
  assert.equal(byId.ptoPay.amount, calc.cents(4 * 30.99));
  assert.equal(byId.schedChg.amount, calc.cents(1 * 30.99));
  assert.equal(byId.stdEarn.amount, 100);
  assert.equal(byId.stdTxbl.amount, 40);
  assert.equal(byId.restShift.amount, 10);
  assert.equal(byId.nonEarn.amount, 0.12);
  assert.equal(byId.otInct.amount, 5);
  assert.equal(byId.schedAdd.amount, 8);
  assert.equal(byId.inctHrly.amount, 12);
  assert.equal(byId.stkEarn.amount, 0.75);
  assert.equal(result.nontaxableEarn, 100);
  assert.ok(result.grossPay > result.taxableGross);
  assert.equal(result.grossPay - result.taxableGross, 100);
});

test("STD EARNINGS is not taxed and 401(k) does not reduce Social Security", function () {
  const withStd = period({ earningInputs: { protPto: 1.84, stdEarn: 100 } });
  assert.equal(withStd.regularPay, 2479.2);
  assert.equal(withStd.protPtoPay, 57.02);
  assert.equal(withStd.grossPay, 2636.22);
  assert.equal(withStd.socSec, 151.28);
  assert.equal(withStd.medicare, 35.38);
  assert.equal(withStd.federalWH, 273.82);
  assert.equal(withStd.stateWH, 112.95);
  assert.equal(withStd.netPay, 1780.71);

  const noRetirement = period({
    earningInputs: { protPto: 1.84, stdEarn: 100 },
    deductionSettings: { k401: { on: false, rate: 6 } }
  });
  assert.equal(noRetirement.socSec, withStd.socSec);
  assert.ok(noRetirement.federalWH > withStd.federalWH);
});

test("starting year-to-date keeps overtime and each earnings line", function () {
  const folded = calc.foldSeedEarnings({
    hours: 80,
    overtimehours: 10,
    earnings: { stdEarn: 100, protPto: 2, ptoPay: 4 }
  }, 30.99, 1.5);
  assert.equal(folded.regularPay, calc.cents(80 * 30.99));
  assert.equal(folded.overtimeHours, 10);
  assert.equal(folded.overtimePay, calc.cents(10 * 30.99 * 1.5));
  assert.equal(folded.earnings.stdEarn.amount, 100);
  assert.equal(folded.earnings.protPto.amount, calc.cents(2 * 30.99));
  assert.equal(folded.earnings.ptoPay.hours, 4);
  assert.equal(folded.ptoPay, calc.cents(4 * 30.99));
  assert.equal(folded.nontaxableEarn, 100);
  assert.equal(
    folded.grossPay,
    calc.cents(folded.regularPay + folded.overtimePay + 100 + folded.earnings.protPto.amount + folded.earnings.ptoPay.amount)
  );

  const lump = calc.foldSeedEarnings({ hours: 80, gross: 5000 }, 30.99, 1.5);
  assert.equal(lump.regularPay, 5000);
  assert.equal(lump.overtimePay, 0);
  assert.equal(lump.earnings.stdEarn.amount, 0);
  assert.equal(lump.grossPay, 5000);
});

test("insurance and retirement are a percent of the check, not a typed dollar", function () {
  const off = calc.deductionCatalog.reduce(function (acc, item) {
    acc[item.id] = { on: false, rate: 0 };
    return acc;
  }, {});
  off.std = { on: true, rate: 0.22 };
  off.k401 = { on: true, rate: 6 };
  const result = period({ deductionSettings: off });
  const gross = 2479.2;
  assert.equal(result.grossPay, gross);
  const std = result.deductionLines.filter(function (line) { return line.id === "std"; })[0];
  const k401 = result.deductionLines.filter(function (line) { return line.id === "k401"; })[0];
  assert.equal(std.amount, calc.cents(gross * 0.0022));
  assert.equal(k401.amount, calc.cents(gross * 0.06));
  assert.equal(std.basis, "percent");
  assert.equal(k401.basis, "percent");
});

test("unchecked plans drop off and flat deductions are dollars per paycheck", function () {
  const result = period({
    deductionSettings: {
      med: { on: false, rate: 2.5 },
      advance: { on: true, rate: 40 },
      loan: { on: true, rate: 25 }
    }
  });
  const ids = result.deductionLines.map(function (line) { return line.id; });
  assert.equal(ids.indexOf("med"), -1);
  const advance = result.deductionLines.filter(function (line) { return line.id === "advance"; })[0];
  const loan = result.deductionLines.filter(function (line) { return line.id === "loan"; })[0];
  assert.equal(advance.amount, 40);
  assert.equal(loan.amount, 25);
});

test("Social Security stops at the wage base", function () {
  const result = period({
    hourlyRate: 100,
    regularHours: 10,
    deductionSettings: calc.deductionCatalog.reduce(function (acc, item) {
      acc[item.id] = { on: false, rate: 0 };
      return acc;
    }, {}),
    ytdFicaWagesBefore: 184450
  });
  assert.equal(result.grossPay, 1000);
  assert.equal(result.socSec, calc.cents(50 * 0.062));
});

test("last 6 weeks add 4 overtime hours on a 4.5 hour year-to-date average", function () {
  // Outside the $30.99 sample. $38.20 an hour, biweekly, Friday pay dates.
  // 2026 has 25 biweekly checks from Jan 2 through Dec 4.
  // The first 22 average 4.5 overtime hours. The last 3 cover six weeks
  // and each add 4 overtime hours. Year-to-date is the running sum.
  const rate = 38.2;
  const priorChecks = 22;
  const priorOtHours = 4.5;
  const recentOtHours = 4;
  const payDates = ["2026-11-06", "2026-11-20", "2026-12-04"];
  const ytd = {
    regularHours: 0,
    regularPay: 0,
    overtimeHours: 0,
    overtimePay: 0,
    grossPay: 0,
    federalWH: 0,
    stateWH: 0,
    socSec: 0,
    medicare: 0,
    netPay: 0,
    deductions: {}
  };

  function runCheck(overtimeHours) {
    const ficaBefore = calc.cents(ytd.regularPay + ytd.overtimePay - (ytd.section125 || 0));
    const result = period({
      hourlyRate: rate,
      regularHours: 80,
      overtimeHours: overtimeHours,
      ytdFicaWagesBefore: ficaBefore
    });
    ytd.regularHours += 80;
    ytd.regularPay = calc.cents(ytd.regularPay + result.regularPay);
    ytd.overtimeHours += result.overtimeHours;
    ytd.overtimePay = calc.cents(ytd.overtimePay + result.overtimePay);
    ytd.grossPay = calc.cents(ytd.grossPay + result.grossPay);
    ytd.federalWH = calc.cents(ytd.federalWH + result.federalWH);
    ytd.stateWH = calc.cents(ytd.stateWH + result.stateWH);
    ytd.socSec = calc.cents(ytd.socSec + result.socSec);
    ytd.medicare = calc.cents(ytd.medicare + result.medicare);
    ytd.section125 = calc.cents((ytd.section125 || 0) + result.section125);
    ytd.netPay = calc.cents(ytd.netPay + result.netPay);
    result.deductionLines.forEach(function (line) {
      ytd.deductions[line.id] = calc.cents((ytd.deductions[line.id] || 0) + line.amount);
    });
    return result;
  }

  for (let n = 0; n < priorChecks; n += 1) runCheck(priorOtHours);
  assert.equal(ytd.overtimeHours / priorChecks, 4.5);
  assert.equal(ytd.overtimeHours, 99);
  assert.equal(ytd.overtimePay, calc.cents(22 * 4.5 * rate * 1.5));

  const stubs = payDates.map(function (payDate) {
    const result = runCheck(recentOtHours);
    const ded = {};
    result.deductionLines.forEach(function (line) { ded[line.id] = line; });
    return {
      payDate: payDate,
      overtimeHours: result.overtimeHours,
      overtimePay: result.overtimePay,
      regularPay: result.regularPay,
      grossPay: result.grossPay,
      netPay: result.netPay,
      federalWH: result.federalWH,
      ytdRegularHours: ytd.regularHours,
      ytdRegularPay: ytd.regularPay,
      ytdOvertimeHours: ytd.overtimeHours,
      ytdOvertimePay: ytd.overtimePay,
      ytdGross: ytd.grossPay,
      ytdFederal: ytd.federalWH,
      ytdNet: ytd.netPay,
      k401: ded.k401.amount,
      ytd401k: ytd.deductions.k401
    };
  });

  assert.equal(stubs.length, 3);
  stubs.forEach(function (stub) {
    assert.equal(stub.overtimeHours, 4);
    assert.equal(stub.overtimePay, 229.2);
    assert.equal(stub.regularPay, 3056);
    assert.equal(stub.grossPay, 3285.2);
    assert.equal(stub.netPay, 2188.43);
    assert.equal(stub.k401, 197.11);
  });

  assert.deepEqual(stubs.map(function (stub) { return stub.payDate; }), payDates);
  assert.deepEqual(stubs.map(function (stub) { return stub.ytdOvertimeHours; }), [103, 107, 111]);
  assert.deepEqual(stubs.map(function (stub) { return stub.ytdOvertimePay; }), [5901.9, 6131.1, 6360.3]);
  assert.deepEqual(stubs.map(function (stub) { return stub.ytdRegularHours; }), [1840, 1920, 2000]);
  assert.deepEqual(stubs.map(function (stub) { return stub.ytdRegularPay; }), [70288, 73344, 76400]);
  assert.deepEqual(stubs.map(function (stub) { return stub.ytdGross; }), [76189.9, 79475.1, 82760.3]);
  assert.deepEqual(stubs.map(function (stub) { return stub.ytdNet; }), [50753.65, 52942.08, 55130.51]);
  assert.equal(stubs[2].ytd401k, 4965.59);
  assert.equal(stubs[2].federalWH, 356.18);
  assert.equal(stubs[2].ytdFederal, 8972.92);
});

test("classic stubs keep a single pre-tax amount and do not add corporate earnings", function () {
  const result = period({
    corporate: false,
    pretaxLump: 100,
    posttaxLump: 20,
    earningInputs: { protPto: 8, stdEarn: 500 }
  });
  assert.equal(result.corporateEarnings.length, 0);
  assert.equal(result.grossPay, 2479.2);
  assert.equal(result.pretax, 100);
  assert.equal(result.posttax, 20);
  assert.ok(result.socSec < calc.percentage(2479.2, 6.2));
});

test("salary pays the fixed amount per period with no hours or overtime", function () {
  const result = period({
    corporate: false,
    payType: "salary",
    salaryPerPeriod: 2800,
    regularHours: 80,
    overtimeHours: 5,
    federalExempt: true,
    stateExempt: true,
    ssExempt: true,
    medicareExempt: true
  });
  assert.equal(result.payType, "salary");
  assert.equal(result.regularPay, 2800);
  assert.equal(result.overtimePay, 0);
  assert.equal(result.totalHours, 80);
  assert.equal(result.grossPay, 2800);
  assert.equal(result.totalDeductions, 0);
  assert.equal(result.netPay, 2800);
});

test("fixed withholding amounts replace the flat rates (net-guaranteed gross-up)", function () {
  const result = period({
    corporate: false,
    payType: "salary",
    salaryPerPeriod: 3301.02,
    federalRate: 12,
    stateRate: 4.95,
    federalAmount: "101.81",
    stateAmount: "146.69"
  });
  assert.equal(result.federalWH, 101.81);
  assert.equal(result.stateWH, 146.69);
  assert.equal(Math.round(result.socSec * 100) / 100, 204.66);
  assert.equal(Math.round(result.medicare * 100) / 100, 47.86);
  assert.equal(Math.round(result.netPay * 100) / 100, 2800);
});
