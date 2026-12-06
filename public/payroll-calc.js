// Pure payroll math for corporate statements. No DOM.
// Loaded in the browser before script.js, and required by the node test.
(function (root) {
  "use strict";

  var SOCIAL_SECURITY_RATE = 6.2;
  var MEDICARE_RATE = 1.45;
  var SS_WAGE_BASE_BY_YEAR = { 2024: 168600, 2025: 176100, 2026: 184500 };
  var SS_WAGE_BASE_FALLBACK = 184500;

  var deductionCatalog = [
    { id: "std",     label: "INS STD",       tax: "post", basis: "percent", rate: 0.25, defaultOn: true },
    { id: "ltd",     label: "INS LTD",       tax: "post", basis: "percent", rate: 0.80, defaultOn: true },
    { id: "med",     label: "INS MED",       tax: "125",  basis: "percent", rate: 2.50, defaultOn: true },
    { id: "den",     label: "INS DEN",       tax: "125",  basis: "percent", rate: 0.50, defaultOn: true },
    { id: "add",     label: "INS AD&D",      tax: "125",  basis: "percent", rate: 0.05, defaultOn: true },
    { id: "crit",    label: "CRITICAL ILL",  tax: "125",  basis: "percent", rate: 0.35, defaultOn: true },
    { id: "advance", label: "WAGE ADVANCE",  tax: "post", basis: "flat",    rate: 0,    defaultOn: false },
    { id: "savings", label: "SAVINGS",       tax: "post", basis: "percent", rate: 1,    defaultOn: false },
    { id: "k401cu",  label: "CATCH UP 401K", tax: "401k", basis: "percent", rate: 0,    defaultOn: false },
    { id: "k401",    label: "401K",          tax: "401k", basis: "percent", rate: 6,    defaultOn: true },
    { id: "loan",    label: "401K LOAN",     tax: "post", basis: "flat",    rate: 0,    defaultOn: false },
    { id: "acc",     label: "ACCIDENT",      tax: "125",  basis: "percent", rate: 0.10, defaultOn: true },
    { id: "stk",     label: "CO STK CONT",   tax: "post", basis: "percent", rate: 0,    defaultOn: false },
    { id: "espp",    label: "STOCK PURCH",   tax: "post", basis: "percent", rate: 1,    defaultOn: false },
    { id: "vis",     label: "INS VIS",       tax: "125",  basis: "percent", rate: 0.15, defaultOn: true }
  ];

  var earningsCatalog = [
    { id: "stdEarn",   label: "STD EARNINGS",    basis: "amount", taxable: false },
    { id: "stdTxbl",   label: "STD EARN-TXBL",   basis: "amount", taxable: true },
    { id: "restShift", label: "REST BTWN SHFT",  basis: "amount", taxable: true },
    { id: "nonEarn",   label: "NONEARNDPWRPMT",  basis: "amount", taxable: true },
    { id: "otInct",    label: "OVERTIME/INCT",   basis: "amount", taxable: true },
    { id: "protPto",   label: "PROT PTO USED",   basis: "hours",  taxable: true },
    { id: "schedAdd",  label: "SCHDCNG ADDPAY",  basis: "amount", taxable: true },
    { id: "inctHrly",  label: "INCTV HRLY",      basis: "amount", taxable: true },
    { id: "ptoPay",    label: "PTO PAY",         basis: "hours",  taxable: true },
    { id: "stkEarn",   label: "CO STK CONT",     basis: "amount", taxable: true },
    { id: "schedChg",  label: "SCHED CHANGE",    basis: "hours",  taxable: true }
  ];

  function cents(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function percentage(base, rate) {
    return Math.max(0, base) * (Math.max(0, rate) / 100);
  }

  function num(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function computeEarnings(rate, inputs) {
    var lines = [];
    var taxable = 0;
    var nontaxable = 0;
    var hourly = num(rate);
    earningsCatalog.forEach(function (item) {
      var raw = num(inputs && inputs[item.id]);
      var hours = item.basis === "hours" ? raw : 0;
      var amount = item.basis === "hours" ? cents(hours * hourly) : cents(raw);
      if (item.taxable) taxable += amount;
      else nontaxable += amount;
      lines.push({
        id: item.id,
        label: item.label,
        basis: item.basis,
        taxable: item.taxable,
        hours: hours,
        rate: item.basis === "hours" ? hourly : 0,
        amount: amount
      });
    });
    return { lines: lines, taxable: cents(taxable), nontaxable: cents(nontaxable) };
  }

  function computeDeductions(gross, settings, priorMap) {
    var lines = [];
    var section125 = 0;
    var retirement = 0;
    var posttax = 0;
    deductionCatalog.forEach(function (item) {
      var setting = (settings && settings[item.id]) || { on: false, rate: 0 };
      var prior = priorMap && priorMap[item.id] ? num(priorMap[item.id]) : 0;
      if (!setting.on && prior <= 0) return;
      var amount = 0;
      if (setting.on) {
        amount = item.basis === "flat" ? cents(setting.rate) : cents(percentage(gross, setting.rate));
      }
      if (item.tax === "125") section125 += amount;
      else if (item.tax === "401k") retirement += amount;
      else posttax += amount;
      lines.push({
        id: item.id,
        label: item.label,
        tax: item.tax,
        basis: item.basis,
        rate: num(setting.rate),
        amount: amount,
        ytd: cents(prior + amount)
      });
    });
    return {
      lines: lines,
      section125: cents(section125),
      retirement: cents(retirement),
      posttax: cents(posttax)
    };
  }

  // Split a starting year-to-date seed onto the same rows as a statement.
  // A lone gross amount stays on regular pay. Overtime and each earnings line
  // are carried on their own rows once any of those amounts is entered.
  function foldSeedEarnings(seed, rate, otMultiplier) {
    seed = seed || {};
    var hourly = num(rate);
    var mult = num(otMultiplier) || 1.5;
    var earnings = {};
    var taxable = 0;
    var nontaxable = 0;
    var anyLine = false;
    earningsCatalog.forEach(function (item) {
      var stored = seed.earnings ? seed.earnings[item.id] : null;
      if (stored != null && stored !== "") anyLine = true;
      var raw = num(stored);
      var hours = item.basis === "hours" ? raw : 0;
      var amount = item.basis === "hours" ? cents(hours * hourly) : cents(raw);
      earnings[item.id] = { hours: hours, amount: amount };
      if (item.taxable) taxable += amount;
      else nontaxable += amount;
    });
    var otHours = num(seed.overtimehours);
    var otSpecified = seed.overtime != null && seed.overtime !== "";
    if (otHours || otSpecified) anyLine = true;
    var otPay = otSpecified ? num(seed.overtime) : cents(otHours * hourly * mult);
    var regularHours = num(seed.hours);
    var grossSpecified = seed.gross != null && seed.gross !== "";
    var regularPay = (!anyLine && grossSpecified) ? num(seed.gross) : cents(regularHours * hourly);
    var pto = earnings.ptoPay || { hours: 0, amount: 0 };
    taxable = cents(taxable);
    nontaxable = cents(nontaxable);
    otPay = cents(otPay);
    regularPay = cents(regularPay);
    return {
      regularHours: regularHours,
      regularPay: regularPay,
      overtimeHours: otHours,
      overtimePay: otPay,
      earnings: earnings,
      taxableOther: taxable,
      nontaxableEarn: nontaxable,
      grossPay: cents(regularPay + otPay + taxable + nontaxable),
      ptoHours: pto.hours,
      ptoPay: pto.amount
    };
  }

  function defaultDeductionSettings() {
    var settings = {};
    deductionCatalog.forEach(function (item) {
      settings[item.id] = { on: !!item.defaultOn, rate: item.rate };
    });
    return settings;
  }

  // One pay period. STD EARNINGS is in gross and is excluded from taxable wages.
  // 401(k) reduces income-tax wages only. Section 125 benefits also reduce FICA wages.
  function computePeriod(input) {
    var p = input || {};
    var corporate = !!p.corporate;
    var salaried = p.payType === "salary";
    var hourlyRate = num(p.hourlyRate);
    // A salaried period pays a fixed amount with no overtime. Hours worked
    // are still recorded for the stub, but they do not change the pay.
    var regularHours = num(p.regularHours);
    var overtimeHours = salaried ? 0 : num(p.overtimeHours);
    var otMultiplier = num(p.otMultiplier) || 1.5;
    var other = corporate ? computeEarnings(hourlyRate, p.earningInputs || {}) : { lines: [], taxable: 0, nontaxable: 0 };
    var regularPay = salaried ? cents(p.salaryPerPeriod) : regularHours * hourlyRate;
    var overtimeRate = hourlyRate * otMultiplier;
    var overtimePay = overtimeHours * overtimeRate;
    if (corporate) {
      regularPay = cents(regularPay);
      overtimePay = cents(overtimePay);
    }
    var taxableGross = regularPay + overtimePay + other.taxable;
    var grossPay = taxableGross + other.nontaxable;

    var pretax = 0;
    var posttax = 0;
    var section125 = 0;
    var retirement = 0;
    var deductionLines = [];
    if (corporate) {
      var computed = computeDeductions(grossPay, p.deductionSettings || {}, p.priorDeductions || {});
      deductionLines = computed.lines;
      section125 = computed.section125;
      retirement = computed.retirement;
      pretax = cents(section125 + retirement);
      posttax = computed.posttax;
    } else {
      pretax = num(p.pretaxLump);
      posttax = num(p.posttaxLump);
      section125 = pretax;
      retirement = 0;
    }

    var fitWages = Math.max(0, taxableGross - section125 - retirement);
    var ficaWages = Math.max(0, taxableGross - section125);
    var fedTaxable = Math.max(0, fitWages - num(p.federalAllowances) * 20);
    var stTaxable = Math.max(0, fitWages - num(p.stateExemptions) * 10);
    // A fixed per-period amount (from the employee's actual withholding
    // calculation) replaces the flat-rate estimate when one is entered.
    var fedFixed = p.federalAmount != null && p.federalAmount !== "";
    var stFixed = p.stateAmount != null && p.stateAmount !== "";
    var federalWH = p.federalExempt ? 0
      : fedFixed ? cents(p.federalAmount) + num(p.additionalFederal)
      : percentage(fedTaxable, num(p.federalRate)) + num(p.additionalFederal);
    var stateWH = p.stateExempt ? 0
      : stFixed ? cents(p.stateAmount)
      : percentage(stTaxable, num(p.stateRate));

    var year = num(p.year) || 2026;
    var ssBase = SS_WAGE_BASE_BY_YEAR[year] || SS_WAGE_BASE_FALLBACK;
    var ssCapRemaining = Math.max(0, ssBase - Math.max(0, num(p.ytdFicaWagesBefore)));
    var ssTaxable = Math.min(ficaWages, ssCapRemaining);
    var socSec = p.ssExempt ? 0 : percentage(ssTaxable, SOCIAL_SECURITY_RATE);
    var medicare = p.medicareExempt ? 0 : percentage(ficaWages, MEDICARE_RATE);

    // Each withholding line is taken in whole cents, as payroll does, so the
    // printed lines always add up to the printed net pay.
    federalWH = cents(federalWH);
    stateWH = cents(stateWH);
    socSec = cents(socSec);
    medicare = cents(medicare);

    var totalDeductions = federalWH + stateWH + socSec + medicare + pretax + posttax;
    var netPay = Math.max(0, grossPay - totalDeductions);
    var prot = other.lines.filter(function (line) { return line.id === "protPto"; })[0] || { hours: 0, amount: 0 };
    var pto = other.lines.filter(function (line) { return line.id === "ptoPay"; })[0] || { hours: 0, amount: 0 };

    return {
      payType: salaried ? "salary" : "hourly",
      regularHours: regularHours,
      regularPay: regularPay,
      overtimeHours: overtimeHours,
      overtimeRate: overtimeRate,
      overtimePay: overtimePay,
      taxableGross: taxableGross,
      grossPay: grossPay,
      taxableOther: other.taxable,
      nontaxableEarn: other.nontaxable,
      corporateEarnings: other.lines,
      pretax: pretax,
      posttax: posttax,
      section125: section125,
      retirement: retirement,
      deductionLines: deductionLines,
      federalWH: federalWH,
      stateWH: stateWH,
      socSec: socSec,
      medicare: medicare,
      totalDeductions: totalDeductions,
      netPay: netPay,
      totalHours: regularHours + overtimeHours,
      ptoHours: pto.hours,
      ptoPay: pto.amount,
      protPtoHours: prot.hours,
      protPtoPay: prot.amount
    };
  }

  var api = {
    cents: cents,
    percentage: percentage,
    deductionCatalog: deductionCatalog,
    earningsCatalog: earningsCatalog,
    defaultDeductionSettings: defaultDeductionSettings,
    foldSeedEarnings: foldSeedEarnings,
    computeEarnings: computeEarnings,
    computeDeductions: computeDeductions,
    computePeriod: computePeriod
  };

  root.PaystubCalc = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
