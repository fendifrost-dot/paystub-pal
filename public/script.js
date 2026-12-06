(function () {
  "use strict";

  // ===========================================================================
  // Constants
  // ===========================================================================
  var STORAGE_KEYS = {
    companies:       "paystub.companies",
    employees:       "paystub.employees",
    stubs:           "paystub.stubs",
    activeCompanyId: "paystub.activeCompanyId"
  };

  // State tax rates are baked in. Only Illinois for now — add more here to expand.
  var STATE_CONFIG = {
    IL: { label: "Illinois", code: "IL", defaultStateTaxRate: 4.95 }
  };

  var SOCIAL_SECURITY_RATE = 6.2;
  var MEDICARE_RATE        = 1.45;

  // Social Security wage base — once YTD taxable wages hit this, SS withholding
  // stops for the rest of the calendar year. Update as SSA announces new caps.
  // Source: SSA annual Fact Sheet (October prior year).
  var SS_WAGE_BASE_BY_YEAR = {
    2024: 168600,
    2025: 176100,
    2026: 184500   // estimate; replace with official figure when announced
  };
  var SS_WAGE_BASE_FALLBACK = 184500;

  var FREQUENCY_DAYS = {
    weekly:      7,
    biweekly:    14,
    semimonthly: 15,
    monthly:     30,
    yearly:      365
  };

  var FREQUENCY_LABEL = {
    weekly:      "Weekly",
    biweekly:    "Bi-Weekly",
    semimonthly: "Semi-Monthly",
    monthly:     "Monthly",
    yearly:      "Yearly"
  };

  var FILING_ABBREV = { single: "S", married: "M", head: "H" };
  var FILING_LABEL  = { single: "Single", married: "Married", head: "Head of household" };

  // Catalogs and period math live in payroll-calc.js so the node test and the
  // statement use the same numbers.
  var CORPORATE_DEDUCTIONS = PaystubCalc.deductionCatalog;
  var CORPORATE_EARNINGS = PaystubCalc.earningsCatalog;

  var SEED_YTD_FIELDS = [
    "seedYtdHours", "seedYtdGross",
    "seedYtdOvertimeHours", "seedYtdOvertime",
    "seedYtdFederal", "seedYtdState",
    "seedYtdSocialSecurity", "seedYtdMedicare",
    "seedYtdPretax", "seedYtdPosttax",
    "seedYtdNet"
  ];

  // ===========================================================================
  // State (in memory)
  // ===========================================================================
  var companies       = loadData(STORAGE_KEYS.companies);
  var employees       = loadData(STORAGE_KEYS.employees);
  var stubs           = loadData(STORAGE_KEYS.stubs);
  var activeCompanyId = loadString(STORAGE_KEYS.activeCompanyId);

  // Cached element references
  var form           = document.getElementById("paystub-form");
  var companySelect  = document.getElementById("companySelect");
  var employeeSelect = document.getElementById("employeeSelect");

  // ===========================================================================
  // Init
  // ===========================================================================
  renderEarningsEditor();
  renderDeductionEditor();
  renderSeedEarnings();
  migrateLegacyData();
  bindEvents();
  setDefaultDates();
  syncPayTypeFields();
  hydrateCompanySelect();
  hydrateEmployeeSelect();
  updateContext();
  generateStub();

  // ===========================================================================
  // Migrations
  // ===========================================================================
  //
  // Old shape: employees were a flat list with no companyId.
  // New shape: every employee belongs to a company. Assign orphans to the first
  // saved company so no data is lost.
  function migrateLegacyData() {
    if (!employees.length) return;
    var firstCompanyId = companies.length ? companies[0].id : null;

    var touched = false;
    employees.forEach(function (e) {
      if (!e.companyId) {
        e.companyId = firstCompanyId;
        touched = true;
      }
    });
    if (touched) saveData(STORAGE_KEYS.employees, employees);
  }

  // ===========================================================================
  // Event wiring
  // ===========================================================================
  function bindEvents() {
    // Prevent accidental form submission (e.g. pressing Enter in an input).
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      generateStub();
    });
    form.setAttribute("onsubmit", "return false;");

    // Company
    document.getElementById("saveCompanyBtn").addEventListener("click", saveCompany);
    document.getElementById("newCompanyBtn").addEventListener("click", newCompanyForm);
    document.getElementById("deleteCompanyBtn").addEventListener("click", deleteActiveCompany);
    companySelect.addEventListener("change", onCompanyChange);

    // Employee
    document.getElementById("saveEmployeeBtn").addEventListener("click", saveEmployee);
    document.getElementById("newEmployeeBtn").addEventListener("click", newEmployeeForm);
    document.getElementById("deleteEmployeeBtn").addEventListener("click", deleteActiveEmployee);
    employeeSelect.addEventListener("change", onEmployeeChange);

    // Pay period / state
    document.getElementById("payDate").addEventListener("change", function () {
      autoCalcPeriod(); generateStub();
    });
    document.getElementById("payType").addEventListener("change", syncPayTypeFields);
    document.getElementById("payFrequency").addEventListener("change", function () {
      autoCalcPeriod(); generateStub();
    });
    document.getElementById("state").addEventListener("change", generateStub);

    // Primary action (Generate PDF auto-saves to history too)
    document.getElementById("generatePdfBtn").addEventListener("click", generatePDF);
    document.getElementById("batchBtn").addEventListener("click", createStatementsForAll);
    document.getElementById("ytdBtn").addEventListener("click", showYearToDate);
    document.getElementById("ytdAllBtn").addEventListener("click", showYearToDateAll);

    // Data backup
    document.getElementById("exportBtn").addEventListener("click", exportJSON);
    document.getElementById("importBtn").addEventListener("click", function () {
      document.getElementById("importFileInput").click();
    });
    document.getElementById("importFileInput").addEventListener("change", importJSON);

    // Live-update on any input (except readonly period fields)
    form.addEventListener("input", function (e) {
      if (!e.target || !e.target.id) return;
      if (e.target.id === "periodStart" || e.target.id === "periodEnd") return;
      generateStub();
    });
    form.addEventListener("change", function (e) {
      if (!e.target || !e.target.id) return;
      generateStub();
    });
  }

  // ===========================================================================
  // Period auto-calc
  // ===========================================================================
  function parseInputDate(iso) {
    if (!iso) return null;
    var d = new Date(iso + "T00:00:00");
    return isNaN(d.getTime()) ? null : d;
  }

  function addDays(date, delta) {
    var out = new Date(date.getTime());
    out.setDate(out.getDate() + delta);
    return out;
  }

  // Stub with the greatest periodEnd (same company/employee/tax year) where
  // periodEnd is strictly before the current pay date — so we can chain the
  // next period to run from prior.periodEnd + 1 day without leaving gaps.
  function findPriorStubForChaining(companyId, employeeId, currentPayDateStr) {
    if (!companyId || !employeeId || !currentPayDateStr) return null;
    var year = yearFromInputDate(currentPayDateStr);
    if (!year) return null;
    var best = null;
    var bestEnd = "";
    stubs.forEach(function (s) {
      if (s.ytdRecord) return;
      if (s.companyId !== companyId || s.employeeId !== employeeId) return;
      if (yearFromInputDate(s.payDate) !== year) return;
      if (!s.periodEnd) return;
      // Only an earlier paycheck can anchor this one; re-making a stub must
      // not chain off its own saved copy or a later stub.
      if (s.payDate >= currentPayDateStr) return;
      if (s.periodEnd >= currentPayDateStr) return;
      if (!best || s.periodEnd > bestEnd) {
        best = s;
        bestEnd = s.periodEnd;
      }
    });
    return best;
  }

  function autoCalcPeriod() {
    var raw  = valueOf("payDate");
    var freq = valueOf("payFrequency") || "biweekly";
    if (!raw) return;

    var payDate = parseInputDate(raw);
    if (!payDate) return;

    var span = FREQUENCY_DAYS[freq] || FREQUENCY_DAYS.biweekly;
    var priorStub = findPriorStubForChaining(activeCompanyId, employeeSelect.value, raw);

    var start;
    var end;

    if (priorStub && priorStub.periodEnd) {
      var priorEnd = parseInputDate(priorStub.periodEnd);
      if (priorEnd) {
        start = addDays(priorEnd, 1);
        end   = addDays(start, span - 1);
        // A chained period must still end before the pay date.
        if (!(end < payDate)) { start = null; end = null; }
      }
    }

    if (!start || !end) {
      // No prior stub: fall back to independent calc (payDate minus 2-day lag).
      end = new Date(payDate);
      end.setDate(end.getDate() - 2);
      start = new Date(end);
      start.setDate(start.getDate() - (span - 1));
    }

    document.getElementById("periodStart").value = toInputDate(start);
    document.getElementById("periodEnd").value   = toInputDate(end);
  }

  // Pay period as printed. A missing start date is derived from the end date
  // and pay frequency so the stub never reads "to MM/DD/YY" alone.
  function payPeriodText(startStr, endStr, freq) {
    var end = parseInputDate(endStr);
    var start = parseInputDate(startStr);
    if (!start && end) {
      var span = FREQUENCY_DAYS[freq] || FREQUENCY_DAYS.biweekly;
      start = addDays(end, -(span - 1));
    }
    if (!start || !end) return "--";
    return readableDate(toInputDate(start)) + " to " + readableDate(toInputDate(end));
  }

  function setDefaultDates() {
    var today = new Date();
    document.getElementById("payDate").value = toInputDate(today);
    autoCalcPeriod();
  }

  // ===========================================================================
  // Company CRUD
  // ===========================================================================
  function hydrateCompanySelect() {
    renderSelect(companySelect, companies, "Select company");
    if (activeCompanyId && companies.find(function (c) { return c.id === activeCompanyId; })) {
      companySelect.value = activeCompanyId;
      applyCompany(getActiveCompany());
    } else if (companies.length) {
      activeCompanyId = companies[0].id;
      saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId);
      companySelect.value = activeCompanyId;
      applyCompany(companies[0]);
    }
    refreshCompanyButtons();
    refreshEmptyState();
  }

  function refreshCompanyButtons() {
    document.getElementById("deleteCompanyBtn").hidden = !getActiveCompany();
  }

  function refreshEmptyState() {
    document.getElementById("emptyState").hidden = companies.length > 0;
  }

  function onCompanyChange() {
    activeCompanyId = companySelect.value || null;
    saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId || "");
    var c = getActiveCompany();
    if (c) applyCompany(c); else clearCompanyFields();
    hydrateEmployeeSelect();  // employee list depends on active company
    resetStubEarnings(getActiveEmployee());  // don't carry prior company's pay
    updateContext();
    refreshCompanyButtons();
    generateStub();
  }

  function saveCompany() {
    try {
      if (!valueOf("companyName")) {
        flashButton("saveCompanyBtn", "Name required", true);
        return;
      }
      var prev = companies.find(function (c) { return c.id === (companySelect.value || ""); }) || {};
      var company = Object.assign({}, prev, {
        id:               companySelect.value || genId(),
        name:             valueOf("companyName"),
        address1:         valueOf("companyAddress1"),
        address2:         valueOf("companyAddress2"),
        ein:              valueOf("companyEin"),
        state:            valueOf("state"),
        website:          valueOf("companyWebsite"),
        statementFormat:  valueOf("statementFormat") || "classic",
        deductions:       readDeductionSettings()
      });
      var idx = companies.findIndex(function (c) { return c.id === company.id; });
      if (idx >= 0) companies[idx] = company; else companies.push(company);
      saveData(STORAGE_KEYS.companies, companies);

      activeCompanyId = company.id;
      saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId);

      hydrateCompanySelect();
      companySelect.value = activeCompanyId;
      hydrateEmployeeSelect();
      applyDeductionSettings(company.deductions);
      var formatEl = document.getElementById("statementFormat");
      if (formatEl) formatEl.value = company.statementFormat || "classic";
      updateContext();
      generateStub();
      flashButton("saveCompanyBtn", "Saved \u2713", false);
    } catch (err) {
      console.error("saveCompany failed:", err);
      flashButton("saveCompanyBtn", "Save failed", true);
    }
  }

  function newCompanyForm() {
    companySelect.value = "";
    activeCompanyId = null;
    saveString(STORAGE_KEYS.activeCompanyId, "");
    clearCompanyFields();
    hydrateEmployeeSelect();
    resetStubEarnings(null);  // blank slate for a brand-new company
    refreshCompanyButtons();
    updateContext();
    generateStub();
    document.getElementById("companyName").focus();
  }

  function deleteActiveCompany() {
    var c = getActiveCompany();
    if (!c) return;
    var empCount = employees.filter(function (e) { return e.companyId === c.id; }).length;
    var stubCount = stubs.filter(function (s) { return s.companyId === c.id; }).length;
    var msg = "Delete \"" + c.name + "\"?\n\n" +
              "This will also remove " + empCount + " employee(s) and " +
              stubCount + " saved stub(s) for this company.";
    if (!window.confirm(msg)) return;

    companies = companies.filter(function (x) { return x.id !== c.id; });
    employees = employees.filter(function (e) { return e.companyId !== c.id; });
    stubs     = stubs.filter(function (s) { return s.companyId !== c.id; });
    saveData(STORAGE_KEYS.companies, companies);
    saveData(STORAGE_KEYS.employees, employees);
    saveData(STORAGE_KEYS.stubs,     stubs);

    activeCompanyId = companies.length ? companies[0].id : null;
    saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId || "");

    hydrateCompanySelect();
    hydrateEmployeeSelect();
    updateContext();
    generateStub();
  }

  function applyCompany(c) {
    document.getElementById("companyName").value     = c.name || "";
    document.getElementById("companyAddress1").value = c.address1 || "";
    document.getElementById("companyAddress2").value = c.address2 || "";
    document.getElementById("companyEin").value      = c.ein || "";
    document.getElementById("state").value           = c.state || "IL";
    document.getElementById("companyWebsite").value  = c.website || "";
    var formatEl = document.getElementById("statementFormat");
    if (formatEl) formatEl.value = c.statementFormat || "classic";
    applyDeductionSettings(c.deductions || null);
  }

  function clearCompanyFields() {
    ["companyName", "companyAddress1", "companyAddress2", "companyEin", "companyWebsite"].forEach(function (id) {
      document.getElementById(id).value = "";
    });
    document.getElementById("state").value = "IL";
    var formatEl = document.getElementById("statementFormat");
    if (formatEl) formatEl.value = "classic";
    applyDeductionSettings(null);
  }

  function getActiveCompany() {
    return companies.find(function (c) { return c.id === activeCompanyId; }) || null;
  }

  // The Active company dropdown is empty until Save company. A typed company
  // name is enough to create the record the year-to-date and PDF actions need.
  function ensureActiveCompany() {
    if (companySelect.value) {
      var selected = companies.find(function (c) { return c.id === companySelect.value; });
      if (selected) {
        activeCompanyId = selected.id;
        saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId);
        return selected;
      }
    }
    var current = getActiveCompany();
    if (current) return current;
    var name = valueOf("companyName");
    if (!name) return null;
    var company = {
      id: genId(),
      name: name,
      address1: valueOf("companyAddress1"),
      address2: valueOf("companyAddress2"),
      ein: valueOf("companyEin"),
      state: valueOf("state") || "IL",
      website: valueOf("companyWebsite"),
      statementFormat: valueOf("statementFormat") || "classic",
      deductions: readDeductionSettings()
    };
    companies.push(company);
    saveData(STORAGE_KEYS.companies, companies);
    activeCompanyId = company.id;
    saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId);
    hydrateCompanySelect();
    companySelect.value = activeCompanyId;
    refreshCompanyButtons();
    refreshEmptyState();
    updateContext();
    return getActiveCompany();
  }

  // ===========================================================================
  // Employee CRUD
  // ===========================================================================
  function hydrateEmployeeSelect() {
    var list = employees.filter(function (e) { return e.companyId === activeCompanyId; });
    renderSelect(employeeSelect, list, list.length ? "Select employee" : "(no employees yet)");
    if (list.length) {
      employeeSelect.value = list[0].id;
      applyEmployee(list[0]);
    } else {
      employeeSelect.value = "";
      clearEmployeeFields();
    }
    refreshEmployeeButtons();
    renderStubHistory();
  }

  function refreshEmployeeButtons() {
    var hasEmployee = !!employeeSelect.value || !!valueOf("employeeName");
    document.getElementById("deleteEmployeeBtn").hidden = !employeeSelect.value;
    var disabled = !activeCompanyId && !valueOf("companyName");
    document.getElementById("saveEmployeeBtn").disabled = disabled;
    document.getElementById("newEmployeeBtn").disabled = !activeCompanyId;
    document.getElementById("generatePdfBtn").disabled = disabled || !hasEmployee;
  }

  function ensureActiveEmployee() {
    if (!ensureActiveCompany()) return null;
    var current = getActiveEmployee();
    if (current) return current;
    var name = valueOf("employeeName");
    if (!name) return null;
    var employee = {
      id: genId(),
      companyId: activeCompanyId,
      name: name,
      employeeId: valueOf("employeeId"),
      employeeAddress1: valueOf("employeeAddress1"),
      employeeAddress2: valueOf("employeeAddress2"),
      ssnLast4: valueOf("ssnLast4"),
      federalFilingStatus: valueOf("federalFilingStatus"),
      federalAllowances: numberOf("federalAllowances"),
      stateExemptions: numberOf("stateExemptions"),
      isFederalExempt: valueOf("isFederalExempt"),
      isStateExempt: valueOf("isStateExempt"),
      isSocialSecurityExempt: valueOf("isSocialSecurityExempt"),
      isMedicareExempt: valueOf("isMedicareExempt"),
      additionalFederal: numberOf("additionalFederal"),
      federalWHAmount: valueOf("federalWHAmount"),
      stateWHAmount: valueOf("stateWHAmount"),
      hourlyRate: numberOf("hourlyRate"),
      payType: valueOf("payType") || "hourly",
      salaryPerPeriod: numberOf("salaryPerPeriod"),
      depositBank: valueOf("depositBank"),
      depositLast4: valueOf("depositLast4"),
      deposit2Bank: valueOf("deposit2Bank"),
      deposit2Last4: valueOf("deposit2Last4"),
      deposit2Amount: numberOf("deposit2Amount"),
      ptoAvailable: numberOf("ptoAvailable"),
      protectedPto: numberOf("protectedPto"),
      deductions: readDeductionSettings(),
      seedYtd: readSeedYtd(null)
    };
    employees.push(employee);
    saveData(STORAGE_KEYS.employees, employees);
    hydrateEmployeeSelect();
    employeeSelect.value = employee.id;
    applyEmployee(employee);
    refreshEmployeeButtons();
    updateContext();
    return getActiveEmployee();
  }

  function onEmployeeChange() {
    var emp = getActiveEmployee();
    if (emp) applyEmployee(emp); else clearEmployeeFields();
    resetStubEarnings(emp);  // start the new person's stub clean
    refreshEmployeeButtons();
    renderStubHistory();
    updateContext();
    generateStub();
  }

  function saveEmployee() {
    try {
      if (!ensureActiveCompany()) {
        flashButton("saveEmployeeBtn", "Company name required", true);
        return;
      }
      if (!valueOf("employeeName")) {
        flashButton("saveEmployeeBtn", "Name required", true);
        return;
      }
      var existing = getActiveEmployee();
      var employee = Object.assign({}, existing || {}, {
        id:                     employeeSelect.value || genId(),
        companyId:              activeCompanyId,
        name:                   valueOf("employeeName"),
        employeeId:             valueOf("employeeId"),
        employeeAddress1:       valueOf("employeeAddress1"),
        employeeAddress2:       valueOf("employeeAddress2"),
        ssnLast4:               valueOf("ssnLast4"),
        federalFilingStatus:    valueOf("federalFilingStatus"),
        federalAllowances:      numberOf("federalAllowances"),
        stateExemptions:        numberOf("stateExemptions"),
        isFederalExempt:        valueOf("isFederalExempt"),
        isStateExempt:          valueOf("isStateExempt"),
        isSocialSecurityExempt: valueOf("isSocialSecurityExempt"),
        isMedicareExempt:       valueOf("isMedicareExempt"),
        additionalFederal:      numberOf("additionalFederal"),
        federalWHAmount:        valueOf("federalWHAmount"),
        stateWHAmount:          valueOf("stateWHAmount"),
        hourlyRate:             numberOf("hourlyRate"),
        payType:                valueOf("payType") || "hourly",
        salaryPerPeriod:        numberOf("salaryPerPeriod"),
        depositBank:            valueOf("depositBank"),
        depositLast4:           valueOf("depositLast4"),
        deposit2Bank:           valueOf("deposit2Bank"),
        deposit2Last4:          valueOf("deposit2Last4"),
        deposit2Amount:         numberOf("deposit2Amount"),
        ptoAvailable:           numberOf("ptoAvailable"),
        protectedPto:           numberOf("protectedPto"),
        deductions:             readDeductionSettings(),
        // Preserve existing YTD seed if no new values entered
        seedYtd: readSeedYtd(existing && existing.seedYtd)
      });
      var idx = employees.findIndex(function (e) { return e.id === employee.id; });
      if (idx >= 0) employees[idx] = employee; else employees.push(employee);
      saveData(STORAGE_KEYS.employees, employees);

      hydrateEmployeeSelect();
      employeeSelect.value = employee.id;
      applyEmployee(employee);
      refreshEmployeeButtons();
      updateContext();
      generateStub();
      flashButton("saveEmployeeBtn", "Saved \u2713", false);
    } catch (err) {
      console.error("saveEmployee failed:", err);
      flashButton("saveEmployeeBtn", "Save failed", true);
    }
  }

  function newEmployeeForm() {
    if (!activeCompanyId) return;
    employeeSelect.value = "";
    clearEmployeeFields();
    resetStubEarnings(null);  // blank slate for a brand-new employee
    refreshEmployeeButtons();
    updateContext();
    generateStub();
    document.getElementById("employeeName").focus();
  }

  function deleteActiveEmployee() {
    var emp = getActiveEmployee();
    if (!emp) return;
    var n = stubs.filter(function (s) { return s.employeeId === emp.id; }).length;
    var msg = "Delete employee \"" + emp.name + "\"?\n\n" +
              "This will also remove " + n + " saved stub(s).";
    if (!window.confirm(msg)) return;

    employees = employees.filter(function (x) { return x.id !== emp.id; });
    stubs     = stubs.filter(function (s) { return s.employeeId !== emp.id; });
    saveData(STORAGE_KEYS.employees, employees);
    saveData(STORAGE_KEYS.stubs,     stubs);

    hydrateEmployeeSelect();
    updateContext();
    generateStub();
  }

  function applyEmployee(e) {
    document.getElementById("employeeName").value        = e.name || "";
    document.getElementById("employeeId").value          = e.employeeId || "";
    document.getElementById("employeeAddress1").value    = e.employeeAddress1 || "";
    document.getElementById("employeeAddress2").value    = e.employeeAddress2 || "";
    document.getElementById("ssnLast4").value            = e.ssnLast4 || "";
    document.getElementById("federalFilingStatus").value = e.federalFilingStatus || "single";
    document.getElementById("federalAllowances").value   = String(e.federalAllowances || 0);
    document.getElementById("stateExemptions").value     = String(e.stateExemptions || 0);
    document.getElementById("isFederalExempt").value        = e.isFederalExempt || "no";
    document.getElementById("isStateExempt").value          = e.isStateExempt || "no";
    document.getElementById("isSocialSecurityExempt").value = e.isSocialSecurityExempt || "no";
    document.getElementById("isMedicareExempt").value       = e.isMedicareExempt || "no";
    document.getElementById("additionalFederal").value      = String(e.additionalFederal || 0);
    setVal("federalWHAmount", e.federalWHAmount != null ? String(e.federalWHAmount) : "");
    setVal("stateWHAmount",   e.stateWHAmount   != null ? String(e.stateWHAmount)   : "");
    setVal("depositBank", e.depositBank || "");
    setVal("depositLast4", e.depositLast4 || "");
    setVal("deposit2Bank", e.deposit2Bank || "");
    setVal("deposit2Last4", e.deposit2Last4 || "");
    setVal("deposit2Amount", e.deposit2Amount != null ? String(e.deposit2Amount) : "0");
    setVal("ptoAvailable", e.ptoAvailable != null ? String(e.ptoAvailable) : "0");
    setVal("payType", e.payType || "hourly");
    setVal("salaryPerPeriod", e.salaryPerPeriod ? String(e.salaryPerPeriod) : "");
    syncPayTypeFields();
    setVal("protectedPto", e.protectedPto != null ? String(e.protectedPto) : "0");
    var company = getActiveCompany();
    applyDeductionSettings((company && company.deductions) || null);
    if (e.deductions) applyDeductionSettings(e.deductions);
    applySeedYtd(e.seedYtd);
  }

  function clearEmployeeFields() {
    [
      "employeeName", "employeeId",
      "employeeAddress1", "employeeAddress2", "ssnLast4"
    ].forEach(function (id) { document.getElementById(id).value = ""; });
    document.getElementById("federalFilingStatus").value = "single";
    document.getElementById("federalAllowances").value = "0";
    document.getElementById("stateExemptions").value = "0";
    document.getElementById("additionalFederal").value = "0";
    setVal("federalWHAmount", "");
    setVal("stateWHAmount", "");
    document.getElementById("isFederalExempt").value = "no";
    document.getElementById("isStateExempt").value = "no";
    document.getElementById("isSocialSecurityExempt").value = "no";
    document.getElementById("isMedicareExempt").value = "no";
    setVal("depositBank", "");
    setVal("depositLast4", "");
    setVal("deposit2Bank", "");
    setVal("deposit2Last4", "");
    setVal("deposit2Amount", "0");
    setVal("ptoAvailable", "0");
    setVal("protectedPto", "0");
    var companyPlan = getActiveCompany();
    applyDeductionSettings((companyPlan && companyPlan.deductions) || null);
    applySeedYtd(null);
  }

  function getActiveEmployee() {
    return employees.find(function (e) {
      return e.id === employeeSelect.value && e.companyId === activeCompanyId;
    }) || null;
  }

  // ===========================================================================
  // Seed-YTD (one-time starting balance per employee)
  // ===========================================================================
  function readSeedYtd(existing) {
    var out = existing ? Object.assign({}, existing) : {};
    var anySet = false;
    SEED_YTD_FIELDS.forEach(function (id) {
      var raw = valueOf(id);
      var key = id.replace("seedYtd", "").toLowerCase();
      if (raw !== "") {
        out[key] = Number(raw) || 0;
        anySet = true;
      }
    });
    var earnings = Object.assign({}, out.earnings || {});
    CORPORATE_EARNINGS.forEach(function (item) {
      var raw = valueOf("seedYtdEarn_" + item.id);
      if (raw !== "") {
        earnings[item.id] = Number(raw) || 0;
        anySet = true;
      }
    });
    if (Object.keys(earnings).length) out.earnings = earnings;
    return anySet || existing ? out : null;
  }

  function applySeedYtd(seed) {
    SEED_YTD_FIELDS.forEach(function (id) {
      var key = id.replace("seedYtd", "").toLowerCase();
      var el = document.getElementById(id);
      if (!el) return;
      el.value = (seed && seed[key] != null) ? String(seed[key]) : "";
    });
    CORPORATE_EARNINGS.forEach(function (item) {
      var el = document.getElementById("seedYtdEarn_" + item.id);
      if (!el) return;
      var stored = seed && seed.earnings ? seed.earnings[item.id] : null;
      el.value = stored != null ? String(stored) : "";
    });
  }

  function renderSeedEarnings() {
    var root = document.getElementById("seedEarnings");
    if (!root) return;
    var html = "<div class='grid two-col' style='margin-top:0.85rem'>";
    html += "<label>Seed YTD overtime hours<input id='seedYtdOvertimeHours' type='number' min='0' step='0.0001' placeholder='0' /></label>";
    html += "<label>Seed YTD overtime pay<input id='seedYtdOvertime' type='number' min='0' step='0.01' placeholder='auto: hours × rate × OT multiplier' /></label>";
    CORPORATE_EARNINGS.forEach(function (item) {
      var unit = item.basis === "hours" ? "hours" : "dollars";
      html += "<label>Seed YTD " + esc(item.label) + " (" + unit + ")" +
        "<input id='seedYtdEarn_" + item.id + "' type='number' min='0' step='0.01' placeholder='0' /></label>";
    });
    html += "</div>";
    root.innerHTML = html;
  }

  // ===========================================================================
  // Per-period earnings isolation
  // ---------------------------------------------------------------------------
  // The earnings inputs (rate, hours, OT, deductions) live on the stub form,
  // not the employee record. Without an explicit reset they persist across a
  // company/employee switch — silently carrying one person's pay into the next
  // person's first stub. resetStubEarnings() clears the per-period amounts on
  // every context switch; for a returning employee it pre-fills the recurring
  // fields from their most recent saved stub so continuity is kept without
  // cross-contamination.
  // ===========================================================================
  function latestStubFor(companyId, employeeId) {
    if (!companyId || !employeeId) return null;
    return stubs
      .filter(function (s) { return !s.ytdRecord && s.companyId === companyId && s.employeeId === employeeId; })
      .sort(function (a, b) { return String(b.payDate).localeCompare(String(a.payDate)); })[0] || null;
  }

  // Show salary or hourly inputs to match the pay type.
  function syncPayTypeFields() {
    var salaried = valueOf("payType") === "salary";
    document.querySelectorAll(".salary-only").forEach(function (el) { el.hidden = !salaried; });
    document.querySelectorAll(".hourly-only").forEach(function (el) { el.hidden = salaried; });
  }

  function setVal(id, v) {
    var el = document.getElementById(id);
    if (el) el.value = v;
  }

  function resetStubEarnings(emp) {
    var latest = emp ? latestStubFor(emp.companyId, emp.id) : null;
    // Salaried hours repeat each period, so carry them from the last stub.
    var salariedNow = (emp && emp.payType === "salary") || (latest && latest.payType === "salary");
    setVal("regularHours", salariedNow && latest && latest.regularHours ? String(latest.regularHours) : "");
    setVal("overtimeHours", "");
    setVal("hourlyRate", emp && emp.hourlyRate ? String(emp.hourlyRate) : (latest ? String(latest.hourlyRate || "") : ""));
    setVal("payType", (emp && emp.payType) || (latest && latest.payType) || "hourly");
    setVal("salaryPerPeriod", emp && emp.salaryPerPeriod ? String(emp.salaryPerPeriod) : (latest && latest.salaryPerPeriod ? String(latest.salaryPerPeriod) : ""));
    syncPayTypeFields();
    setVal("otMultiplier",      latest ? String(latest.otMultiplier || 1.5) : "1.5");
    setVal("pretaxDeductions",  latest ? String(latest.pretax || 0) : "0");
    setVal("postTaxDeductions", latest ? String(latest.posttax || 0) : "0");
    applyEarningInputs(null);
    setVal("adviceNumber", "");
  }

  // ===========================================================================
  // Core calculation + render
  // ---------------------------------------------------------------------------
  // Pipeline: buildStubModel (pure calc) -> renderStub (DOM only) -> saveStub
  // Every consumer (live preview, Generate PDF, save-to-history) uses the SAME
  // model object. This guarantees preview === saved === PDF, and removes the
  // earlier bug where a re-render after save dropped current-period dollars
  // from YTD while keeping current-period hours.
  // ===========================================================================

  // Pure: reads form + in-memory state, returns a model. No DOM writes.
  function buildStubModel() {
    var stateCode = valueOf("state");
    var stateCfg  = STATE_CONFIG[stateCode] || STATE_CONFIG.IL;

    var payType        = valueOf("payType") === "salary" ? "salary" : "hourly";
    var salaried       = payType === "salary";
    var salaryPerPeriod = numberOf("salaryPerPeriod");
    var hourlyRate     = numberOf("hourlyRate");
    var regularHours   = numberOf("regularHours");
    var overtimeHours  = salaried ? 0 : numberOf("overtimeHours");
    var otMultiplier   = numberOf("otMultiplier", 1.5);
    var federalRate    = numberOf("federalTaxRate", 12);
    var additionalFed  = numberOf("additionalFederal");
    var fedAllow       = numberOf("federalAllowances");
    var stExemptNum    = numberOf("stateExemptions");
    var corporate      = valueOf("statementFormat") === "corporate";

    var fedExempt = valueOf("isFederalExempt")        === "yes";
    var stExempt  = valueOf("isStateExempt")          === "yes";
    var ssExempt  = valueOf("isSocialSecurityExempt") === "yes";
    var mcExempt  = valueOf("isMedicareExempt")       === "yes";

    var payDateStr = valueOf("payDate");
    var year       = yearFromInputDate(payDateStr) || (new Date()).getFullYear();

    // Rollup excludes any saved stub matching the current pay date so we can
    // always add "this period" on top without double-counting.
    var roll = rollupYtd(activeCompanyId, employeeSelect.value, year, payDateStr);

    var earningInputs = {};
    CORPORATE_EARNINGS.forEach(function (item) {
      earningInputs[item.id] = corporate ? numberOf("earn_" + item.id) : 0;
    });
    var calc = PaystubCalc.computePeriod({
      corporate: corporate,
      payType: payType,
      salaryPerPeriod: salaryPerPeriod,
      hourlyRate: hourlyRate,
      regularHours: regularHours,
      overtimeHours: overtimeHours,
      otMultiplier: otMultiplier,
      earningInputs: earningInputs,
      deductionSettings: corporate ? readDeductionSettings() : {},
      priorDeductions: roll.deductions || {},
      federalRate: federalRate,
      additionalFederal: additionalFed,
      federalAmount: valueOf("federalWHAmount"),
      stateAmount: valueOf("stateWHAmount"),
      federalAllowances: fedAllow,
      stateExemptions: stExemptNum,
      federalExempt: fedExempt,
      stateExempt: stExempt,
      ssExempt: ssExempt,
      medicareExempt: mcExempt,
      stateRate: stateCfg.defaultStateTaxRate,
      year: year,
      ytdFicaWagesBefore: (roll.regularPay + roll.overtimePay + roll.taxableOther) - roll.section125,
      pretaxLump: numberOf("pretaxDeductions"),
      posttaxLump: numberOf("postTaxDeductions")
    });
    var other = { lines: calc.corporateEarnings, taxable: calc.taxableOther, nontaxable: calc.nontaxableEarn };
    var protLine = earningLine(other.lines, "protPto");
    var ptoHours = calc.ptoHours;
    var ptoPay = calc.ptoPay;
    var regularPay = calc.regularPay;
    var overtimeRate = calc.overtimeRate;
    var overtimePay = calc.overtimePay;
    var grossPay = calc.grossPay;
    var pretax = calc.pretax;
    var posttax = calc.posttax;
    var section125 = calc.section125;
    var retirement = calc.retirement;
    var deductionLines = calc.deductionLines;
    var federalWH = calc.federalWH;
    var stateWH = calc.stateWH;
    var socSec = calc.socSec;
    var medicare = calc.medicare;
    var totalDed = calc.totalDeductions;
    var netPay = calc.netPay;
    var totalHrs = calc.totalHours;

    var ytd = {
      regularHours:  roll.regularHours  + regularHours,
      regularPay:    roll.regularPay    + regularPay,
      overtimeHours: roll.overtimeHours + overtimeHours,
      overtimePay:   roll.overtimePay   + overtimePay,
      ptoHours:      (roll.earnings.ptoPay ? roll.earnings.ptoPay.hours : 0) + ptoHours,
      ptoPay:        (roll.earnings.ptoPay ? roll.earnings.ptoPay.amount : 0) + ptoPay,
      taxableOther:  roll.taxableOther + other.taxable,
      nontaxableEarn: roll.nontaxableEarn + other.nontaxable,
      earnings:      mergeEarningYtd(roll.earnings, other.lines),
      federalWH:     roll.federalWH     + federalWH,
      stateWH:       roll.stateWH       + stateWH,
      socSec:        roll.socSec        + socSec,
      medicare:      roll.medicare      + medicare,
      pretax:        roll.pretax        + pretax,
      posttax:       roll.posttax       + posttax,
      section125:    roll.section125    + section125,
      retirement:    roll.retirement    + retirement,
      netPay:        roll.netPay        + netPay
    };
    ytd.totalHours = ytd.regularHours + ytd.overtimeHours;
    ytd.grossPay   = ytd.regularPay + ytd.overtimePay + ytd.taxableOther + ytd.nontaxableEarn;
    ytd.totalDed   = ytd.federalWH + ytd.stateWH + ytd.socSec + ytd.medicare + ytd.pretax + ytd.posttax;

    var earningsLines = [];
    if (salaried) {
      // Salary prints as a fixed amount; hours and rate columns stay blank.
      earningsLines.push({
        desc: "Salary",
        // Hours print only when they are tracked; untracked salary shows the amount alone.
        hours: regularHours > 0 ? regularHours : null, rate: null, current: regularPay,
        ytdHours: (regularHours > 0 || ytd.regularHours > 0) ? ytd.regularHours : null, ytd: ytd.regularPay
      });
    } else if (hourlyRate > 0 || regularHours > 0 || ytd.regularPay > 0) {
      earningsLines.push({
        desc: "Hourly",
        hours: regularHours, rate: hourlyRate, current: regularPay,
        ytdHours: ytd.regularHours, ytd: ytd.regularPay
      });
    }
    if (overtimeHours > 0 || overtimePay > 0 || ytd.overtimePay > 0) {
      earningsLines.push({
        desc: "Overtime",
        hours: overtimeHours, rate: overtimeRate, current: overtimePay,
        ytdHours: ytd.overtimeHours, ytd: ytd.overtimePay
      });
    }
    if (ptoHours > 0 || ptoPay > 0 || ytd.ptoPay > 0) {
      earningsLines.push({
        desc: "PTO",
        hours: ptoHours, rate: hourlyRate, current: ptoPay,
        ytdHours: ytd.ptoHours, ytd: ytd.ptoPay
      });
    }
    if (earningsLines.length === 0) {
      earningsLines.push({ desc: salaried ? "Salary" : "Hourly", hours: salaried ? null : 0, rate: salaried ? null : 0, current: 0, ytdHours: salaried ? null : 0, ytd: 0 });
    }

    var fedStatusCode  = FILING_ABBREV[valueOf("federalFilingStatus")] || "S";
    var fedStatusLabel = fedStatusCode + " " + fedAllow;
    var stStatusLabel  = stExemptNum > 0 ? String(stExemptNum) : "0 0";

    var whLines = [
      { label: "Social Security",              filing: "",              amount: socSec,    ytd: ytd.socSec    },
      { label: "Medicare",                     filing: "",              amount: medicare,  ytd: ytd.medicare  },
      { label: "Fed Income Tax",               filing: fedStatusLabel,  amount: federalWH, ytd: ytd.federalWH },
      { label: stateCfg.code + " Income Tax",  filing: stStatusLabel,   amount: stateWH,   ytd: ytd.stateWH   }
    ];
    if (pretax  > 0 || ytd.pretax  > 0) whLines.push({ label: "Pre-tax Deductions",  filing: "", amount: pretax,  ytd: ytd.pretax  });
    if (posttax > 0 || ytd.posttax > 0) whLines.push({ label: "Post-tax Deductions", filing: "", amount: posttax, ytd: ytd.posttax });

    return {
      // Identity / context
      companyId:    activeCompanyId,
      employeeId:   employeeSelect.value,
      payDate:      payDateStr,
      periodStart:  valueOf("periodStart"),
      periodEnd:    valueOf("periodEnd"),
      payFrequency: valueOf("payFrequency"),
      stateLabel:   stateCfg.label,
      stateCode:    stateCfg.code,

      // This-period totals (for saving + display)
      payType: payType, salaryPerPeriod: salaryPerPeriod,
      hourlyRate: hourlyRate, otMultiplier: otMultiplier,
      regularHours: regularHours, regularPay: regularPay,
      overtimeHours: overtimeHours, overtimePay: overtimePay, overtimeRate: overtimeRate,
      grossPay: grossPay, pretax: pretax, posttax: posttax,
      section125: section125, retirement: retirement,
      federalWH: federalWH, stateWH: stateWH,
      socSec: socSec, medicare: medicare,
      totalDeductions: totalDed, netPay: netPay, totalHours: totalHrs,
      ptoHours: ptoHours, ptoPay: ptoPay,
      protPtoHours: protLine.hours,
      protPtoPay: protLine.amount,
      corporateEarnings: other.lines,
      earningAmounts: earningAmountMap(other.lines),
      earningHours: earningHourMap(other.lines),
      taxableOther: other.taxable,
      nontaxableEarn: other.nontaxable,
      statementFormat: corporate ? "corporate" : "classic",
      deductionLines: deductionLines,
      deductionAmounts: deductionAmountMap(deductionLines),
      adviceNumber: valueOf("adviceNumber"),

      // YTD values (rollup + this period)
      ytd: ytd,

      // Prepared rendering data
      earningsLines: earningsLines,
      whLines: whLines
    };
  }

  function blankCorporateEarnings() {
    return { lines: [], taxable: 0, nontaxable: 0 };
  }

  function earningLine(lines, id) {
    var found = (lines || []).filter(function (line) { return line.id === id; })[0];
    return found || { id: id, hours: 0, amount: 0, rate: 0, basis: "hours" };
  }

  function readCorporateEarnings(rate) {
    var lines = [];
    var taxable = 0;
    var nontaxable = 0;
    CORPORATE_EARNINGS.forEach(function (item) {
      var raw = numberOf("earn_" + item.id);
      var hours = item.basis === "hours" ? raw : 0;
      var amount = item.basis === "hours" ? cents(hours * rate) : cents(raw);
      if (item.taxable) taxable += amount;
      else nontaxable += amount;
      lines.push({
        id: item.id,
        label: item.label,
        basis: item.basis,
        taxable: item.taxable,
        hours: hours,
        rate: item.basis === "hours" ? rate : 0,
        amount: amount
      });
    });
    return { lines: lines, taxable: cents(taxable), nontaxable: cents(nontaxable) };
  }

  function renderEarningsEditor() {
    var root = document.getElementById("earningsEditor");
    if (!root) return;
    var html = "<table class='ded-table'><thead><tr><th>Earnings</th><th>This period</th><th></th></tr></thead><tbody>";
    CORPORATE_EARNINGS.forEach(function (item) {
      var unit = item.basis === "hours"
        ? "hours × rate"
        : (item.taxable ? "$ taxable" : "$ not taxed");
      html += "<tr><td class='earn-name'>" + esc(item.label) + "</td>" +
        "<td><input id='earn_" + item.id + "' type='number' min='0' step='0.01' value='0' /></td>" +
        "<td class='ded-tag'>" + esc(unit) + "</td></tr>";
    });
    html += "</tbody></table>";
    root.innerHTML = html;
  }

  function applyEarningInputs(stub) {
    CORPORATE_EARNINGS.forEach(function (item) {
      var value = 0;
      if (stub && item.basis === "hours" && stub.earningHours) value = num(stub.earningHours[item.id]);
      else if (stub && item.basis === "amount" && stub.earningAmounts) value = num(stub.earningAmounts[item.id]);
      else if (stub && item.id === "ptoPay") value = num(stub.ptoHours);
      setVal("earn_" + item.id, String(value || 0));
    });
  }

  function earningAmountMap(lines) {
    var map = {};
    (lines || []).forEach(function (line) { map[line.id] = line.amount; });
    return map;
  }

  function earningHourMap(lines) {
    var map = {};
    (lines || []).forEach(function (line) {
      if (line.basis === "hours") map[line.id] = line.hours;
    });
    return map;
  }

  function blankEarningRollup() {
    var map = {};
    CORPORATE_EARNINGS.forEach(function (item) { map[item.id] = { hours: 0, amount: 0 }; });
    return map;
  }

  function mergeEarningYtd(prior, lines) {
    var map = {};
    CORPORATE_EARNINGS.forEach(function (item) {
      var prev = (prior && prior[item.id]) || { hours: 0, amount: 0 };
      var current = earningLine(lines, item.id);
      map[item.id] = {
        hours: num(prev.hours) + num(current.hours),
        amount: cents(num(prev.amount) + num(current.amount))
      };
    });
    return map;
  }

  function deductionAmountMap(lines) {
    var map = {};
    (lines || []).forEach(function (line) { map[line.id] = line.amount; });
    return map;
  }

  function computeCorporateDeductions(gross, ytdMap) {
    var settings = readDeductionSettings();
    var lines = [];
    var section125 = 0;
    var retirement = 0;
    var posttax = 0;
    CORPORATE_DEDUCTIONS.forEach(function (d) {
      var setting = settings[d.id] || { on: false, rate: 0 };
      var prior = ytdMap && ytdMap[d.id] ? num(ytdMap[d.id]) : 0;
      if (!setting.on && prior <= 0) return;
      var amount = 0;
      if (setting.on) {
        amount = d.basis === "flat" ? cents(setting.rate) : cents(percentage(gross, setting.rate));
      }
      if (d.tax === "125") section125 += amount;
      else if (d.tax === "401k") retirement += amount;
      else posttax += amount;
      lines.push({
        id: d.id,
        label: d.label,
        tax: d.tax,
        basis: d.basis,
        rate: setting.rate,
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

  function renderDeductionEditor() {
    var root = document.getElementById("deductionEditor");
    if (!root) return;
    var html = "<div class='ded-list'>";
    CORPORATE_DEDUCTIONS.forEach(function (d) {
      var percent = d.basis !== "flat";
      var hint = percent
        ? (d.tax === "401k"
          ? "Percent of this check · pre-tax, income tax only"
          : (d.tax === "125"
            ? "Percent of this check · pre-tax insurance"
            : "Percent of this check · post-tax"))
        : "Dollars taken from this paycheck";
      html += "<div class='ded-row'>" +
        "<div class='ded-plan'>" +
          "<label class='ded-name'>" +
            "<input id='ded_" + d.id + "_on' type='checkbox'" + (d.defaultOn ? " checked" : "") + " />" +
            "<span>" + esc(d.label) + "</span>" +
          "</label>" +
          "<span class='ded-tag'>" + esc(hint) + "</span>" +
        "</div>" +
        "<div class='ded-rate" + (percent ? "" : " ded-rate--money") + "'>" +
          (percent ? "" : "<span class='ded-unit'>$</span>") +
          "<input id='ded_" + d.id + "_rate' type='number' min='0' step='0.01' value='" + d.rate +
            "' aria-label='" + esc(d.label + (percent ? " percent of this check" : " dollars per paycheck")) + "' />" +
          (percent ? "<span class='ded-unit'>%</span>" : "") +
        "</div>" +
      "</div>";
    });
    html += "</div>";
    root.innerHTML = html;
  }

  function readDeductionSettings() {
    var out = {};
    CORPORATE_DEDUCTIONS.forEach(function (d) {
      var onEl = document.getElementById("ded_" + d.id + "_on");
      var rateEl = document.getElementById("ded_" + d.id + "_rate");
      out[d.id] = {
        on: onEl ? !!onEl.checked : !!d.defaultOn,
        rate: rateEl ? (Number(rateEl.value) || 0) : d.rate
      };
    });
    return out;
  }

  function applyDeductionSettings(saved) {
    CORPORATE_DEDUCTIONS.forEach(function (d) {
      var onEl = document.getElementById("ded_" + d.id + "_on");
      var rateEl = document.getElementById("ded_" + d.id + "_rate");
      if (!onEl || !rateEl) return;
      var row = saved && saved[d.id];
      if (row) {
        onEl.checked = !!row.on;
        rateEl.value = String(row.rate != null ? row.rate : d.rate);
      } else if (!saved) {
        onEl.checked = !!d.defaultOn;
        rateEl.value = String(d.rate);
      }
    });
  }

  // DOM-only: writes the model to the stub preview. No calculations.
  function renderStub(model) {
    var packet = document.getElementById("statementPacket");
    if (packet && !model.keepPacket) {
      packet.hidden = true;
      packet.innerHTML = "";
    }
    var classic = document.querySelector(".stub-paper");
    var corporate = model.statementFormat === "corporate";
    if (classic) classic.hidden = corporate;
    var stmt = document.getElementById("stmtPaper");
    if (stmt) stmt.hidden = !corporate;
    var corpFields = document.getElementById("fsCorporate");
    if (corpFields) corpFields.hidden = !corporate;
    var note = document.getElementById("corporateDeductionNote");
    if (note) note.hidden = !corporate;
    var pre = document.getElementById("pretaxDeductions");
    var post = document.getElementById("postTaxDeductions");
    if (pre && post) {
      pre.readOnly = corporate;
      post.readOnly = corporate;
      if (corporate) {
        pre.value = model.pretax.toFixed(2);
        post.value = model.posttax.toFixed(2);
      }
    }

    if (corporate) {
      renderCorporateStatement(model);
      return;
    }

    renderEarnings("earningsRows", model.earningsLines);
    renderWithholdings("deductionRows", model.whLines);
    updateStubMeta({
      stateLabel: model.stateLabel, stateCode: model.stateCode,
      payType: model.payType,
      grossPay: model.grossPay, totalDeductions: model.totalDeductions, netPay: model.netPay,
      totalHours: model.totalHours,
      ytdGross: model.ytd.grossPay, ytdTotDed: model.ytd.totalDed,
      ytdNet: model.ytd.netPay, ytdHours: model.ytd.totalHours
    });
  }

  function statementPerson(model) {
    var idn = model.identity;
    if (!idn) {
      return {
        name: valueOf("employeeName") || "—",
        addr: [valueOf("employeeAddress1"), valueOf("employeeAddress2")].filter(Boolean).join(", "),
        bank1: valueOf("depositBank"),
        last1: valueOf("depositLast4"),
        bank2: valueOf("deposit2Bank"),
        last2: valueOf("deposit2Last4"),
        extraAmt: numberOf("deposit2Amount"),
        ptoAvailable: numberOf("ptoAvailable"),
        protectedPto: numberOf("protectedPto"),
        filing: FILING_LABEL[valueOf("federalFilingStatus")] || "Single",
        allowances: numberOf("federalAllowances"),
        exemptions: numberOf("stateExemptions"),
        additionalFederal: numberOf("additionalFederal")
      };
    }
    return {
      name: idn.name || "—",
      addr: [idn.address1, idn.address2].filter(Boolean).join(", "),
      bank1: idn.depositBank || "",
      last1: idn.depositLast4 || "",
      bank2: idn.deposit2Bank || "",
      last2: idn.deposit2Last4 || "",
      extraAmt: num(idn.deposit2Amount),
      ptoAvailable: num(idn.ptoAvailable),
      protectedPto: num(idn.protectedPto),
      filing: FILING_LABEL[idn.filing] || "Single",
      allowances: num(idn.allowances),
      exemptions: num(idn.exemptions),
      additionalFederal: num(idn.additionalFederal)
    };
  }

  function renderCorporateStatement(model, root) {
    root = root || document.getElementById("stmtPaper");
    if (!root) return "";
    var html = corporateStatementHtml(model);
    root.innerHTML = html;
    return html;
  }

  function corporateStatementHtml(model) {
    var person = statementPerson(model);
    var extra = cents(Math.min(Math.max(person.extraAmt, 0), model.netPay));
    var primary = cents(model.netPay - extra);
    var last1 = String(person.last1 || "").replace(/\D/g, "").slice(-4);
    var last2 = String(person.last2 || "").replace(/\D/g, "").slice(-4);
    var bank1 = person.bank1;
    var bank2 = person.bank2;
    var showSecond = extra > 0 || bank2 || last2;

    var dist = "";
    if (model.ytdStatement) {
      dist += "<p class='stmt-banner'>Year-to-date statement for " + esc(String(model.taxYear || "")) + ". Totals come from saved statements and the starting year-to-date seed. This is not a new paycheck.</p>";
    }
    dist += "<h2 class='stmt-kicker'>Pay distribution</h2>";
    dist += depositRow("Direct deposit", bank1, last1, primary);
    if (showSecond) dist += depositRow(bank2 ? "Direct deposit" : "Additional deposit", bank2, last2, extra);

    var side =
      "<section class='stmt-block'><h3>Pay category</h3><p>" + (model.payType === "salary" ? "Salary" : "Hourly") + "</p></section>" +
      "<section class='stmt-block'><h3>PTO</h3><dl class='stmt-kv'>" +
        "<dt>PTO available</dt><dd>" + formatStmtHours(person.ptoAvailable) + "</dd>" +
        "<dt>Prot PTO used</dt><dd>" + formatStmtHours(model.protPtoHours) + "</dd>" +
        "<dt>Prot PTO used YTD</dt><dd>" + formatStmtHours(model.ytd.earnings.protPto.hours) + "</dd>" +
        "<dt>Protected PTO</dt><dd>" + formatStmtHours(person.protectedPto) + "</dd>" +
      "</dl></section>" +
      "<section class='stmt-block'><h3>Federal tax withholding</h3><dl class='stmt-kv'>" +
        "<dt>Tax method</dt><dd>" + esc(person.filing) + "</dd>" +
        "<dt>Allowances</dt><dd>" + esc(String(person.allowances)) + "</dd>" +
        "<dt>Additional withholding</dt><dd>" + stmtMoney(person.additionalFederal) + "</dd>" +
      "</dl></section>" +
      "<section class='stmt-block'><h3>State tax withholding</h3><dl class='stmt-kv'>" +
        "<dt>Tax method</dt><dd>" + esc(model.stateLabel) + "</dd>" +
        "<dt>Exemptions</dt><dd>" + esc(String(person.exemptions)) + "</dd>" +
        "<dt>Additional withholding</dt><dd>" + stmtMoney(0) + "</dd>" +
      "</dl></section>";

    var earnRows = "";
    earnRows += stmtEarnRow(model.payType === "salary" ? "SALARY" : "REGULAR EARNING", model.regularHours, model.hourlyRate, model.regularPay, model.ytd.regularPay, model.payType !== "salary");
    earnRows += stmtEarnRow("OVERTIME EARN", model.overtimeHours, model.overtimeRate, model.overtimePay, model.ytd.overtimePay, true);
    (model.corporateEarnings || []).forEach(function (line) {
      var ytdLine = model.ytd.earnings[line.id] || { hours: 0, amount: 0 };
      var showRate = line.basis === "hours" && (line.hours > 0 || ytdLine.hours > 0);
      earnRows += stmtEarnRow(line.label, showRate ? line.hours : "", showRate ? line.rate : 0, line.amount, ytdLine.amount, showRate);
    });
    earnRows += "<tr><td>WRKDHRS</td><td class='num'>" + formatStmtHours(model.totalHours) + "</td><td colspan='3'></td></tr>";
    var earnFoot =
      "<tr><td>Total</td><td></td><td></td><td class='num'>" + stmtMoney(model.grossPay) + "</td><td class='num'>" + stmtMoney(model.ytd.grossPay) + "</td></tr>";

    var taxRows =
      stmtMoneyRow(model.stateLabel.toUpperCase(), model.stateWH, model.ytd.stateWH) +
      stmtMoneyRow("SOCIAL SECURITY", model.socSec, model.ytd.socSec) +
      stmtMoneyRow("MEDICARE", model.medicare, model.ytd.medicare) +
      stmtMoneyRow("FEDERAL INCOME TAX", model.federalWH, model.ytd.federalWH);
    var taxCurrent = cents(model.stateWH + model.socSec + model.medicare + model.federalWH);
    var taxYtd = cents(model.ytd.stateWH + model.ytd.socSec + model.ytd.medicare + model.ytd.federalWH);

    var dedRows = "";
    var dedCurrent = 0;
    var dedYtd = 0;
    model.deductionLines.forEach(function (line) {
      var star = (line.tax === "125" || line.tax === "401k") ? " *" : "";
      dedRows += stmtMoneyRow(line.label + star, line.amount, line.ytd);
      dedCurrent += line.amount;
      dedYtd += line.ytd;
    });
    dedCurrent = cents(dedCurrent);
    dedYtd = cents(dedYtd);

    var advice = model.adviceNumber ? "<p>Advice #: " + esc(model.adviceNumber) + "</p>" : "";
    var co = valueOf("companyName") || "Company";
    var addr = [valueOf("companyAddress1"), valueOf("companyAddress2")].filter(Boolean).join(", ");
    var depositLine = model.ytdStatement
      ? "<p>Year: " + esc(String(model.taxYear || "")) + "</p>"
      : "<p>Deposit date: " + esc(readableDateFull(model.payDate)) + "</p>";

    return "" +
      "<header class='stmt-dist'>" + dist + "</header>" +
      "<div class='stmt-main'>" +
        "<aside>" + side + "</aside>" +
        "<div>" +
          "<table class='stmt-table'><thead><tr>" +
            "<th>Earnings</th><th class='num'>Hours</th><th class='num'>Rate</th><th class='num'>Current</th><th class='num'>Year to date</th>" +
          "</tr></thead><tbody>" + earnRows + "</tbody><tfoot>" + earnFoot + "</tfoot></table>" +
          "<table class='stmt-table'><thead><tr>" +
            "<th>Tax</th><th class='num'>Current</th><th class='num'>Year to date</th>" +
          "</tr></thead><tbody>" + taxRows + "</tbody><tfoot><tr>" +
            "<td>Total</td><td class='num'>" + stmtMoney(taxCurrent) + "</td><td class='num'>" + stmtMoney(taxYtd) + "</td>" +
          "</tr></tfoot></table>" +
          "<table class='stmt-table'><thead><tr>" +
            "<th>Deductions</th><th class='num'>Current</th><th class='num'>Year to date</th>" +
          "</tr></thead><tbody>" + dedRows + "</tbody><tfoot><tr>" +
            "<td>Total</td><td class='num'>" + stmtMoney(dedCurrent) + "</td><td class='num'>" + stmtMoney(dedYtd) + "</td>" +
          "</tr></tfoot></table>" +
          "<p class='stmt-note'>* Pre-tax. Insurance items reduce Social Security and Medicare wages. 401(k) reduces income-tax wages only.</p>" +
        "</div>" +
      "</div>" +
      "<footer class='stmt-meta'>" +
        "<p>Pay period: " + esc(readableDateFull(model.periodStart)) + " – " + esc(readableDateFull(model.periodEnd)) + "</p>" +
        depositLine +
        advice +
        "<p class='paid-to'>Paid to</p>" +
        "<p>" + esc(person.name) + "</p>" +
        "<p>" + esc(person.addr || "—") + "</p>" +
        "<p class='stmt-legal'>Statement of Earnings and Deductions.</p>" +
        "<p class='stmt-legal'>" + esc(co) + (addr ? ", " + esc(addr) : "") + ".</p>" +
        "<p class='stmt-fine'>Non-negotiable record of wages, taxes, and deductions.</p>" +
      "</footer>" +
      "<section class='stmt-net'>" +
        "<div class='lbl'>Net pay</div>" +
        "<div class='col'><span class='sub'>Current</span><strong>" + stmtMoney(model.netPay) + "</strong></div>" +
        "<div class='col'><span class='sub'>Year to date</span><strong>" + stmtMoney(model.ytd.netPay) + "</strong></div>" +
      "</section>";
  }

  function depositRow(kind, bank, last4, amount) {
    var name = bank ? "<div>" + esc(bank) + "</div>" : "";
    var mask = last4 ? "xxxxxxx" + esc(last4) : "";
    return "<div class='stmt-dist-row'><div><div class='stmt-dist-kind'>" + esc(kind.toUpperCase()) + "</div>" +
      name + "</div><div>" + mask + "</div><div class='stmt-amt'>" + stmtMoney(amount) + "</div></div>";
  }

  function stmtEarnRow(label, hours, rate, current, ytdPay, showRate) {
    return "<tr><td>" + esc(label) + "</td><td class='num'>" + (showRate ? formatStmtHours(hours) : "") + "</td><td class='num'>" +
      (showRate ? formatStmtRate(rate) : "") + "</td><td class='num'>" + stmtMoney(current) + "</td><td class='num'>" +
      stmtMoney(ytdPay) + "</td></tr>";
  }

  function stmtMoneyRow(label, current, ytd) {
    return "<tr><td>" + esc(label) + "</td><td class='num'>" + stmtMoney(current) + "</td><td class='num'>" + stmtMoney(ytd) + "</td></tr>";
  }

  function stmtMoney(n) {
    return "$" + formatMoney(n);
  }

  function formatStmtHours(n) { return Number(n || 0).toFixed(2); }
  function formatStmtRate(n) { return "$" + Number(n || 0).toFixed(4); }

  // Convenience: build + render in one call (used by live preview listeners).
  function generateStub() {
    var model = buildStubModel();
    renderStub(model);
    refreshEmployeeButtons();
    return model;
  }

  function renderEarnings(targetId, lines) {
    var root = document.getElementById(targetId);
    root.innerHTML = "";
    lines.forEach(function (line) {
      var tr = document.createElement("tr");
      tr.innerHTML =
        "<td>" + esc(line.desc) + "</td>" +
        "<td class='num'>" + (line.hours == null ? "" : formatHours(line.hours)) + "</td>" +
        "<td class='num'>" + (line.rate == null ? "" : formatRate(line.rate))   + "</td>" +
        "<td class='num'>" + formatMoney(line.current) + "</td>" +
        "<td class='num'>" + (line.ytdHours == null ? "" : formatHours(line.ytdHours)) + "</td>" +
        "<td class='num'>" + formatMoney(line.ytd)    + "</td>";
      root.appendChild(tr);
    });
  }

  function renderWithholdings(targetId, lines) {
    var root = document.getElementById(targetId);
    root.innerHTML = "";
    lines.forEach(function (line) {
      var tr = document.createElement("tr");
      tr.innerHTML =
        "<td>" + esc(line.label) + "</td>" +
        "<td>" + esc(line.filing || "") + "</td>" +
        "<td class='num'>" + formatMoney(line.amount) + "</td>" +
        "<td class='num'>" + formatMoney(line.ytd)    + "</td>";
      root.appendChild(tr);
    });
  }

  function updateStubMeta(d) {
    var companyName = (valueOf("companyName") || "Company Name").toUpperCase();
    setText("stubCompanyName",     companyName);
    setText("stubCompanyAddress1", (valueOf("companyAddress1") || "Address line 1").toUpperCase());
    setText("stubCompanyAddress2", (valueOf("companyAddress2") || "Address line 2").toUpperCase());
    setText("stubEin",             "EIN: " + (valueOf("companyEin") || "--"));
    setText("stubLoc",             "LOC: " + (d.stateCode || "--"));
    setText("stubEeDd",            "EE ID: " + (valueOf("employeeId") || "--") + " DD");

    setText("stubEeNameUpper",  (valueOf("employeeName")     || "--").toUpperCase());
    setText("stubEeAddrUpper1", (valueOf("employeeAddress1") || "--").toUpperCase());
    setText("stubEeAddrUpper2", (valueOf("employeeAddress2") || "--").toUpperCase());

    setText("stubEmployeeName",      valueOf("employeeName")     || "--");
    setText("stubEmployeeAddr1",     valueOf("employeeAddress1") || "--");
    setText("stubEmployeeAddr2",     valueOf("employeeAddress2") || "--");
    setText("stubEmployeeId",        valueOf("employeeId")       || "--");
    setText("stubSsn",               formatSsn(valueOf("ssnLast4")));
    setText("stubFilingStatus",      FILING_LABEL[valueOf("federalFilingStatus")] || "Single");
    setText("stubFederalAllowances", String(numberOf("federalAllowances")));
    setText("stubStateExemptions",   String(numberOf("stateExemptions")));
    setText("stubFederalExempt",     valueOf("isFederalExempt") === "yes" ? "Yes" : "No");
    setText("stubStateExempt",       valueOf("isStateExempt")   === "yes" ? "Yes" : "No");

    setText("stubPayDate",       readableDate(valueOf("payDate")));
    setText("stubPayPeriod",     payPeriodText(valueOf("periodStart"), valueOf("periodEnd"), valueOf("payFrequency")));
    setText("stubPayFrequency",  FREQUENCY_LABEL[valueOf("payFrequency")] || "--");
    setText("stubState",         d.stateLabel);

    setText("stubGrossPay",            formatMoney(d.grossPay));
    setText("stubTotalDeductions",     formatMoney(d.totalDeductions));
    setText("stubNetPay",              formatMoney(d.netPay));
    setText("stubTotalHours",          formatHours(d.totalHours));
    setText("stubTotalHrsWorked",      formatHours(d.totalHours));
    setText("stubYtdGross",            formatMoney(d.ytdGross));
    setText("stubYtdTotalDeductions",  formatMoney(d.ytdTotDed));
    setText("stubYtdNet",              formatMoney(d.ytdNet));
    setText("stubYtdTotalHours",       formatHours(d.ytdHours));
    // A salaried stub with no tracked hours drops the hour totals entirely.
    var hoursUntracked = d.payType === "salary" && !(num(d.totalHours) > 0) && !(num(d.ytdHours) > 0);
    ["stubTotalHoursRow", "stubTotalHrsWorkedRow"].forEach(function (id) {
      var row = document.getElementById(id);
      if (row) row.hidden = hoursUntracked;
    });

    // Footer strip: Company • Address line 2 • website (all optional)
    var co       = valueOf("companyName") || "";
    var cityLine = valueOf("companyAddress2") || "";
    var web      = (valueOf("companyWebsite") || "").replace(/^https?:\/\//i, "");
    var footerParts = [co, cityLine, web].filter(function (p) { return p; });
    setText("stubFooter", footerParts.length ? footerParts.join(" \u2022 ") : "\u00A0");
  }

  // ===========================================================================
  // Stub history + YTD rollup
  // ===========================================================================
  // Sum YTD contributions from seed + all saved stubs for (company, employee, year),
  // EXCLUDING any stub whose payDate matches `excludePayDate`. This exclusion fixes
  // a double-count that occurred after saving: the saved stub landed in history,
  // then generateStub() added it AGAIN via the current-period fields. By excluding
  // the matching payDate here, generateStub can safely always add `current` on top.
  function rollupYtd(companyId, employeeId, year, excludePayDate) {
    var emp = employees.find(function (e) { return e.id === employeeId; });
    var seed = (emp && emp.seedYtd) ? emp.seedYtd : {};

    // Seed represents prior YTD carried forward (typically a mid-year hire's
    // previous-employer totals). The UX optimization here: the user only has to
    // enter ONE value — seed YTD hours — and everything else derives from the
    // employee's current rate + tax profile. Any field they explicitly fill
    // overrides the derived value.
    //
    // Precedence: explicit seed value (if entered) > derived (hours × rate × profile).
    var rate       = numberOf("hourlyRate");
    var fedRate    = numberOf("federalTaxRate", 12);
    var stateCfg   = STATE_CONFIG[valueOf("state")] || STATE_CONFIG.IL;
    var stRate     = stateCfg.defaultStateTaxRate;
    var ssBase     = SS_WAGE_BASE_BY_YEAR[year] || SS_WAGE_BASE_FALLBACK;

    var has = function (k) { return seed[k] != null && seed[k] !== ""; };
    var vf  = function (k) { return Number(seed[k] || 0); };

    var folded       = PaystubCalc.foldSeedEarnings(seed, rate, numberOf("otMultiplier", 1.5));
    var seedGross    = folded.grossPay;
    var seedPretax   = vf("pretax");
    var seedPosttax  = vf("posttax");
    var seedTaxable  = Math.max(0, folded.regularPay + folded.overtimePay + folded.taxableOther - seedPretax);
    var seedFederal  = has("federal")        ? vf("federal")        : percentage(seedTaxable, fedRate);
    var seedState    = has("state")          ? vf("state")          : percentage(seedTaxable, stRate);
    var seedSocSec   = has("socialsecurity") ? vf("socialsecurity") : percentage(Math.min(seedTaxable, ssBase), SOCIAL_SECURITY_RATE);
    var seedMedicare = has("medicare")       ? vf("medicare")       : percentage(seedTaxable, MEDICARE_RATE);
    var seedNet      = has("net")
      ? vf("net")
      : Math.max(0, seedGross - (seedFederal + seedState + seedSocSec + seedMedicare + seedPretax + seedPosttax));

    var acc = {
      regularHours:  folded.regularHours,
      regularPay:    folded.regularPay,
      overtimeHours: folded.overtimeHours,
      overtimePay:   folded.overtimePay,
      ptoHours: folded.ptoHours,
      ptoPay: folded.ptoPay,
      taxableOther: folded.taxableOther,
      nontaxableEarn: folded.nontaxableEarn,
      earnings: folded.earnings,

      federalWH: seedFederal,
      stateWH:   seedState,
      socSec:    seedSocSec,
      medicare:  seedMedicare,
      pretax:    seedPretax,
      posttax:   seedPosttax,
      // Seed pre-tax is a single lump. Treat it as section 125 so FICA YTD
      // stays consistent with older stubs that reduced all pre-tax wages.
      section125: seedPretax,
      retirement: 0,
      netPay:    seedNet,
      deductions: {}
    };
    CORPORATE_DEDUCTIONS.forEach(function (d) { acc.deductions[d.id] = 0; });

    stubs.forEach(function (s) {
      if (s.ytdRecord) return;
      if (s.companyId !== companyId) return;
      if (s.employeeId !== employeeId) return;
      if (yearFromInputDate(s.payDate) !== year) return;
      // A paycheck's YTD counts only stubs paid on or before it. Later saved
      // stubs must not leak into an earlier check's year-to-date.
      if (excludePayDate && String(s.payDate) >= String(excludePayDate)) return;
      acc.regularHours  += num(s.regularHours);
      acc.regularPay    += num(s.regularPay);
      acc.overtimeHours += num(s.overtimeHours);
      acc.overtimePay   += num(s.overtimePay);
      acc.federalWH     += num(s.federalWH);
      acc.stateWH       += num(s.stateWH);
      acc.socSec        += num(s.socSec);
      acc.medicare      += num(s.medicare);
      acc.pretax        += num(s.pretax);
      acc.posttax       += num(s.posttax);
      acc.ptoHours      += num(s.ptoHours);
      acc.ptoPay        += num(s.ptoPay);
      if (s.taxableOther != null) acc.taxableOther += num(s.taxableOther);
      else acc.taxableOther += num(s.ptoPay);
      acc.nontaxableEarn += num(s.nontaxableEarn);
      if (s.earningAmounts) {
        CORPORATE_EARNINGS.forEach(function (item) {
          acc.earnings[item.id].amount += num(s.earningAmounts[item.id]);
          acc.earnings[item.id].hours += num(s.earningHours && s.earningHours[item.id]);
        });
      } else if (num(s.ptoHours) || num(s.ptoPay)) {
        acc.earnings.ptoPay.hours += num(s.ptoHours);
        acc.earnings.ptoPay.amount += num(s.ptoPay);
      }
      acc.section125    += (s.section125 != null) ? num(s.section125) : num(s.pretax);
      acc.retirement    += num(s.retirement);
      acc.netPay        += num(s.netPay);
      CORPORATE_DEDUCTIONS.forEach(function (d) {
        var amt = s.deductionAmounts && s.deductionAmounts[d.id];
        acc.deductions[d.id] += num(amt);
      });
    });
    return acc;
  }

  // Persists a stub from a pre-built model. NOTE: intentionally does NOT call
  // generateStub()/renderStub() — the caller already rendered from the same
  // model, so no re-render is needed. Re-rendering here re-invokes rollupYtd
  // after the stub is in storage, which was the source of the pre-refactor
  // YTD-dollars-short-one-period bug.
  //
  // Returns { ok, error } for structured error handling. Always calls
  // renderStubHistory() so the history list reflects the new/updated row.
  function saveStubToHistory(model) {
    try {
      if (!model) model = buildStubModel();
      if (!model.companyId)  return { ok: false, error: "Company name required" };
      if (!model.employeeId) return { ok: false, error: "Employee name required" };
      if (!model.ytdStatement && !model.payDate) return { ok: false, error: "Pay date required" };

      // A paycheck is idempotent per (company, employee, payDate).
      // A year-to-date record is idempotent per (company, employee, tax year)
      // and is not a paycheck, so it must not replace one.
      var existingIdx = stubs.findIndex(function (s) {
        if (model.ytdStatement) {
          return !!s.ytdRecord &&
                 s.companyId === model.companyId &&
                 s.employeeId === model.employeeId &&
                 s.taxYear === model.taxYear;
        }
        return !s.ytdRecord &&
               s.companyId  === model.companyId &&
               s.employeeId === model.employeeId &&
               s.payDate    === model.payDate;
      });

      var stub = {
        id:           existingIdx >= 0 ? stubs[existingIdx].id : genId(),
        companyId:    model.companyId,
        employeeId:   model.employeeId,
        payDate:      model.payDate,
        periodStart:  model.periodStart,
        periodEnd:    model.periodEnd,
        payFrequency: model.payFrequency,
        payType:      model.payType || "hourly",
        salaryPerPeriod: model.salaryPerPeriod || 0,
        hourlyRate:   model.hourlyRate,
        otMultiplier: model.otMultiplier,
        regularHours: model.regularHours,
        regularPay:   model.regularPay,
        overtimeHours: model.overtimeHours,
        overtimePay:  model.overtimePay,
        grossPay:     model.grossPay,
        pretax:       model.pretax,
        posttax:      model.posttax,
        section125:   model.section125,
        retirement:   model.retirement,
        ptoHours:     model.ptoHours,
        ptoPay:       model.ptoPay,
        protPtoHours: model.protPtoHours,
        protPtoPay:   model.protPtoPay,
        earningAmounts: model.earningAmounts,
        earningHours: model.earningHours,
        taxableOther: model.taxableOther,
        nontaxableEarn: model.nontaxableEarn,
        deductionAmounts: model.deductionAmounts,
        adviceNumber: model.adviceNumber,
        statementFormat: model.statementFormat,
        ytdRecord: !!model.ytdStatement,
        taxYear: model.taxYear || yearFromInputDate(model.payDate),
        federalWH:    model.federalWH,
        stateWH:      model.stateWH,
        socSec:       model.socSec,
        medicare:     model.medicare,
        totalDeductions: model.totalDeductions,
        netPay:       model.netPay,
        savedAt:      new Date().toISOString()
      };

      if (existingIdx >= 0) stubs[existingIdx] = stub; else stubs.push(stub);
      saveData(STORAGE_KEYS.stubs, stubs);
      renderStubHistory();
      return { ok: true, stub: stub };
    } catch (err) {
      console.error("saveStubToHistory failed:", err);
      return { ok: false, error: "Save failed" };
    }
  }

  function renderStubHistory() {
    var root = document.getElementById("stubHistory");
    var yearLabel = document.getElementById("historyYearLabel");
    var year = yearFromInputDate(valueOf("payDate"));
    yearLabel.textContent = year ? String(year) : "";

    var list = stubs
      .filter(function (s) {
        return s.companyId === activeCompanyId &&
               s.employeeId === employeeSelect.value &&
               yearFromInputDate(s.payDate) === year;
      })
      .sort(function (a, b) { return b.payDate.localeCompare(a.payDate); });

      if (!list.length) {
      root.innerHTML = '<p class="empty-note">No saved stubs yet. Generate a PDF to save a paycheck, or use Year-to-date statement to save the year record.</p>';
      return;
    }

    root.innerHTML = "";
    list.forEach(function (s) {
      var row = document.createElement("div");
      row.className = "history-row";
      row.innerHTML =
        '<span class="h-date">' + (s.ytdRecord ? ("YTD " + (s.taxYear || "")) : readableDate(s.payDate)) + '</span>' +
        '<span class="h-amounts">Gross <strong>' + formatMoney(s.grossPay) +
        '</strong> &nbsp;&bull;&nbsp; Net <strong>' + formatMoney(s.netPay) + '</strong></span>' +
        '<button type="button" class="h-load" data-id="' + s.id + '">Load</button>' +
        '<button type="button" class="h-delete" data-id="' + s.id + '">Delete</button>';
      root.appendChild(row);
    });

    root.querySelectorAll(".h-load").forEach(function (btn) {
      btn.addEventListener("click", function () { loadStubFromHistory(btn.dataset.id); });
    });
    root.querySelectorAll(".h-delete").forEach(function (btn) {
      btn.addEventListener("click", function () { deleteStubFromHistory(btn.dataset.id); });
    });
  }

  function loadStubFromHistory(id) {
    var s = stubs.find(function (x) { return x.id === id; });
    if (!s) return;
    if (s.ytdRecord) {
      if (s.payDate) document.getElementById("payDate").value = s.payDate;
      showYearToDate();
      return;
    }
    document.getElementById("payDate").value       = s.payDate || "";
    document.getElementById("periodStart").value   = s.periodStart || "";
    document.getElementById("periodEnd").value     = s.periodEnd || "";
    document.getElementById("payFrequency").value  = s.payFrequency || "biweekly";
    document.getElementById("hourlyRate").value    = String(s.hourlyRate || "");
    setVal("payType", s.payType || "hourly");
    setVal("salaryPerPeriod", s.salaryPerPeriod ? String(s.salaryPerPeriod) : "");
    syncPayTypeFields();
    document.getElementById("regularHours").value  = String(s.regularHours || "");
    document.getElementById("overtimeHours").value = String(s.overtimeHours || "");
    document.getElementById("otMultiplier").value  = String(s.otMultiplier || 1.5);
    document.getElementById("pretaxDeductions").value  = String(s.pretax || 0);
    document.getElementById("postTaxDeductions").value = String(s.posttax || 0);
    applyEarningInputs(s);
    setVal("adviceNumber", s.adviceNumber || "");
    if (s.statementFormat) setVal("statementFormat", s.statementFormat);
    generateStub();
  }

  function deleteStubFromHistory(id) {
    var s = stubs.find(function (x) { return x.id === id; });
    if (!s) return;
    if (!window.confirm("Delete the stub dated " + readableDate(s.payDate) + "?")) return;
    stubs = stubs.filter(function (x) { return x.id !== id; });
    saveData(STORAGE_KEYS.stubs, stubs);
    renderStubHistory();
    generateStub();
  }

  // ===========================================================================
  // Generate PDF (clean, no browser URL/timestamp)
  // ===========================================================================
  //
  // Uses html2pdf.js (loaded from CDN in index.html). Renders the on-screen
  // stub-paper element directly to PDF at US-Letter dimensions, then triggers
  // a download named by employee + pay date. Unlike window.print(), this
  // bypasses Chrome's auto-added page header/footer entirely.
  // Single computation pass. Build the model once, render the DOM from it,
  // persist the stub from the SAME model, then capture the DOM to PDF. There
  // is no second generateStub() call after save — which is what used to cause
  // the YTD dollar fields to drop a period while YTD hours stayed correct.
  var RUN_FIELDS = [
    "payDate", "periodStart", "periodEnd", "payFrequency",
    "payType", "salaryPerPeriod",
    "hourlyRate", "regularHours", "overtimeHours", "otMultiplier",
    "federalTaxRate", "federalWHAmount", "stateWHAmount", "adviceNumber", "statementFormat",
    "pretaxDeductions", "postTaxDeductions"
  ];

  function snapshotFields(ids) {
    var snap = {};
    ids.forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      snap[id] = el.type === "checkbox" ? el.checked : el.value;
    });
    return snap;
  }

  function restoreFields(snap) {
    Object.keys(snap).forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      if (el.type === "checkbox") el.checked = !!snap[id];
      else el.value = snap[id];
    });
  }

  function runFieldIds() {
    return RUN_FIELDS.concat(CORPORATE_EARNINGS.map(function (item) { return "earn_" + item.id; }));
  }

  function companyEmployees() {
    return employees.filter(function (emp) { return emp.companyId === activeCompanyId; });
  }

  function identityFromEmployee(emp) {
    return {
      name: emp.name || "",
      address1: emp.employeeAddress1 || "",
      address2: emp.employeeAddress2 || "",
      depositBank: emp.depositBank || "",
      depositLast4: emp.depositLast4 || "",
      deposit2Bank: emp.deposit2Bank || "",
      deposit2Last4: emp.deposit2Last4 || "",
      deposit2Amount: num(emp.deposit2Amount),
      ptoAvailable: num(emp.ptoAvailable),
      protectedPto: num(emp.protectedPto),
      filing: emp.federalFilingStatus || "single",
      allowances: num(emp.federalAllowances),
      exemptions: num(emp.stateExemptions),
      additionalFederal: num(emp.additionalFederal)
    };
  }

  function ytdSpan(emp, year) {
    var start = "";
    var end = "";
    stubs.forEach(function (s) {
      if (s.companyId !== emp.companyId || s.employeeId !== emp.id) return;
      if (yearFromInputDate(s.payDate) !== year) return;
      if (s.periodStart && (!start || s.periodStart < start)) start = s.periodStart;
      if (s.periodEnd && (!end || s.periodEnd > end)) end = s.periodEnd;
    });
    return { start: start, end: end };
  }

  function buildYtdModel(emp, includeOpenPeriod) {
    var year = yearFromInputDate(valueOf("payDate")) || (new Date()).getFullYear();
    var bag;
    var dedLines = [];
    var usePreview = !!includeOpenPeriod && emp.id === employeeSelect.value && emp.companyId === activeCompanyId;
    if (usePreview) {
      var preview = buildStubModel();
      bag = preview.ytd;
      (preview.deductionLines || []).forEach(function (line) {
        var amt = cents(line.ytd);
        if (amt <= 0) return;
        dedLines.push({ id: line.id, label: line.label, tax: line.tax, amount: amt, ytd: amt });
      });
    } else {
      var roll = rollupYtd(emp.companyId, emp.id, year, null);
      bag = {
        regularHours: roll.regularHours,
        regularPay: roll.regularPay,
        overtimeHours: roll.overtimeHours,
        overtimePay: roll.overtimePay,
        grossPay: roll.regularPay + roll.overtimePay + roll.taxableOther + roll.nontaxableEarn,
        federalWH: roll.federalWH,
        stateWH: roll.stateWH,
        socSec: roll.socSec,
        medicare: roll.medicare,
        pretax: roll.pretax,
        posttax: roll.posttax,
        netPay: roll.netPay,
        earnings: roll.earnings
      };
      CORPORATE_DEDUCTIONS.forEach(function (item) {
        var amt = cents((roll.deductions && roll.deductions[item.id]) || 0);
        if (amt <= 0) return;
        dedLines.push({ id: item.id, label: item.label, tax: item.tax, amount: amt, ytd: amt });
      });
    }
    var ytdEarnings = {};
    var earningAmounts = {};
    var earningHours = {};
    var earnings = CORPORATE_EARNINGS.map(function (item) {
      var prior = (bag.earnings && bag.earnings[item.id]) || { hours: 0, amount: 0 };
      var hours = num(prior.hours);
      var amount = cents(prior.amount);
      var rate = 0;
      if (item.basis === "hours" && hours) rate = num(emp.hourlyRate) || (amount / hours);
      ytdEarnings[item.id] = { hours: hours, amount: amount };
      earningAmounts[item.id] = amount;
      if (item.basis === "hours") earningHours[item.id] = hours;
      return {
        id: item.id, label: item.label, basis: item.basis, taxable: item.taxable,
        hours: hours, rate: rate, amount: amount
      };
    });
    var span = ytdSpan(emp, year);
    var stateCfg = STATE_CONFIG[valueOf("state")] || STATE_CONFIG.IL;
    var prot = ytdEarnings.protPto || { hours: 0, amount: 0 };
    var gross = cents(bag.grossPay);
    var regularPay = cents(bag.regularPay);
    var overtimePay = cents(bag.overtimePay);
    var totalTax = cents(num(bag.federalWH) + num(bag.stateWH) + num(bag.socSec) + num(bag.medicare));
    return {
      ytdStatement: true,
      taxYear: year,
      companyId: emp.companyId,
      employeeId: emp.id,
      statementFormat: "corporate",
      identity: identityFromEmployee(emp),
      stateLabel: stateCfg.label,
      payDate: span.end || (year + "-12-31"),
      periodStart: span.start || (year + "-01-01"),
      periodEnd: span.end || (year + "-12-31"),
      adviceNumber: "",
      payType: emp.payType || "hourly",
      hourlyRate: num(emp.hourlyRate),
      regularHours: num(bag.regularHours),
      regularPay: regularPay,
      overtimeHours: num(bag.overtimeHours),
      overtimePay: overtimePay,
      overtimeRate: num(bag.overtimeHours) ? (overtimePay / num(bag.overtimeHours)) : 0,
      grossPay: gross,
      federalWH: cents(bag.federalWH),
      stateWH: cents(bag.stateWH),
      socSec: cents(bag.socSec),
      medicare: cents(bag.medicare),
      pretax: cents(bag.pretax),
      posttax: cents(bag.posttax),
      netPay: cents(bag.netPay),
      totalHours: num(bag.regularHours) + num(bag.overtimeHours),
      protPtoHours: prot.hours,
      corporateEarnings: earnings,
      earningAmounts: earningAmounts,
      earningHours: earningHours,
      deductionLines: dedLines,
      ytd: {
        regularPay: regularPay,
        overtimePay: overtimePay,
        grossPay: gross,
        federalWH: cents(bag.federalWH),
        stateWH: cents(bag.stateWH),
        socSec: cents(bag.socSec),
        medicare: cents(bag.medicare),
        netPay: cents(bag.netPay),
        totalDed: cents(totalTax + num(bag.pretax) + num(bag.posttax)),
        earnings: ytdEarnings
      }
    };
  }

  function showYearToDate() {
    var emp = ensureActiveEmployee();
    if (!emp) {
      flashButton("ytdBtn", valueOf("companyName") ? "Employee name required" : "Company name required", true);
      return;
    }
    var packet = document.getElementById("statementPacket");
    if (packet) { packet.hidden = true; packet.innerHTML = ""; }
    var model = buildYtdModel(emp, true);
    var saved = saveStubToHistory(model);
    if (!saved.ok) { flashButton("ytdBtn", saved.error || "Save failed", true); return; }
    var classic = document.querySelector(".stub-paper");
    if (classic) classic.hidden = true;
    var stmt = document.getElementById("stmtPaper");
    if (stmt) stmt.hidden = false;
    renderCorporateStatement(model, stmt);
    flashButton("ytdBtn", "YTD saved", false);
  }

  function showYearToDateAll() {
    if (!ensureActiveCompany()) { flashButton("ytdAllBtn", "Company name required", true); return; }
    if (!companyEmployees().length) ensureActiveEmployee();
    var list = companyEmployees();
    if (!list.length) { flashButton("ytdAllBtn", "Employee name required", true); return; }
    var packet = document.getElementById("statementPacket");
    if (!packet) return;
    packet.innerHTML = "";
    var savedCount = 0;
    list.forEach(function (emp) {
      var model = buildYtdModel(emp, emp.id === employeeSelect.value);
      if (saveStubToHistory(model).ok) savedCount += 1;
      var article = document.createElement("article");
      article.className = "stmt-paper";
      article.setAttribute("role", "document");
      renderCorporateStatement(model, article);
      packet.appendChild(article);
    });
    packet.hidden = false;
    var classic = document.querySelector(".stub-paper");
    if (classic) classic.hidden = true;
    var stmt = document.getElementById("stmtPaper");
    if (stmt) stmt.hidden = true;
    flashButton("ytdAllBtn", savedCount + " YTD saved", savedCount !== list.length);
  }

  function createStatementsForAll() {
    if (!ensureActiveCompany()) { flashButton("batchBtn", "Company name required", true); return; }
    if (!valueOf("payDate")) { flashButton("batchBtn", "Pay date required", true); return; }
    if (!companyEmployees().length) ensureActiveEmployee();
    var list = companyEmployees();
    if (!list.length) { flashButton("batchBtn", "Employee name required", true); return; }
    var proceed = window.confirm(
      "Save a statement for " + list.length + " employee(s) on " + readableDate(valueOf("payDate")) + "?\n\n" +
      "Each person uses the rate, hours, and earnings from their last statement. " +
      "Someone with no prior statement uses the numbers on this form. " +
      "Benefit elections stay with each employee."
    );
    if (!proceed) return;

    var fields = runFieldIds();
    var snap = snapshotFields(fields);
    var previousEmployeeId = employeeSelect.value;
    var saved = 0;
    list.forEach(function (emp) {
      employeeSelect.value = emp.id;
      applyEmployee(emp);
      restoreFields(snap);
      var latest = latestStubFor(emp.companyId, emp.id);
      if (latest) {
        setVal("hourlyRate", emp.hourlyRate ? String(emp.hourlyRate) : String(latest.hourlyRate || snap.hourlyRate || ""));
        setVal("regularHours", latest.regularHours != null ? String(latest.regularHours) : (snap.regularHours || ""));
        setVal("overtimeHours", latest.overtimeHours != null ? String(latest.overtimeHours) : (snap.overtimeHours || ""));
        setVal("otMultiplier", latest.otMultiplier ? String(latest.otMultiplier) : (snap.otMultiplier || "1.5"));
        applyEarningInputs(latest);
      } else if (emp.hourlyRate) {
        setVal("hourlyRate", String(emp.hourlyRate));
      }
      if (emp.payType || (latest && latest.payType)) {
        setVal("payType", emp.payType || latest.payType);
        var salary = emp.salaryPerPeriod || (latest && latest.salaryPerPeriod);
        if (salary) setVal("salaryPerPeriod", String(salary));
      }
      var model = buildStubModel();
      if (saveStubToHistory(model).ok) saved += 1;
    });
    employeeSelect.value = previousEmployeeId;
    var current = getActiveEmployee();
    if (current) applyEmployee(current);
    else clearEmployeeFields();
    restoreFields(snap);
    if (current && current.deductions) applyDeductionSettings(current.deductions);
    generateStub();
    renderStubHistory();
    flashButton("batchBtn", saved + " saved", saved !== list.length);
  }

  function visibleYtdRoot() {
    var packet = document.getElementById("statementPacket");
    if (packet && !packet.hidden && packet.querySelector(".stmt-banner")) return packet;
    var stmt = document.getElementById("stmtPaper");
    if (stmt && !stmt.hidden && stmt.querySelector(".stmt-banner")) return stmt;
    return null;
  }

  // html2pdf captures into a box the size of the page minus this margin.
  // The statement is already a full letter sheet with its own padding, so any
  // margin here makes that box narrower than the sheet and cuts off the
  // year-to-date column.
  function pdfOptions(filename, corporate) {
    return {
      margin: [0, 0, 0, 0],
      filename: filename,
      image: { type: "jpeg", quality: 0.98 },
      html2canvas: { scale: 3, useCORS: true, backgroundColor: "#ffffff" },
      jsPDF: { unit: "in", format: "letter", orientation: "portrait" },
      pagebreak: { mode: corporate ? ["css", "legacy"] : ["avoid-all"] }
    };
  }

  function renderPdf(stubEl, emp, payDate) {
    stubEl.classList.add("pdf-rendering");
    var safeName = (emp && emp.name ? emp.name : "employee")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    var filename = "paystub-" + safeName + "-" + (payDate || "statement") + ".pdf";
    var corporate = !stubEl.classList.contains("stub-paper");
    var opt = pdfOptions(filename, corporate);
    flashButton("generatePdfBtn", "Rendering\u2026", false);
    html2pdf().set(opt).from(stubEl).save()
      .then(function () {
        stubEl.classList.remove("pdf-rendering");
        flashButton("generatePdfBtn", "PDF saved \u2713", false);
      })
      .catch(function (err) {
        stubEl.classList.remove("pdf-rendering");
        console.error("PDF generation failed:", err);
        flashButton("generatePdfBtn", "PDF failed", true);
      });
  }

  function generatePDF() {
    try {
      if (typeof html2pdf === "undefined") {
        flashButton("generatePdfBtn", "PDF library not ready", true);
        return;
      }

      var person = ensureActiveEmployee();
      if (!person) {
        flashButton("generatePdfBtn", valueOf("companyName") ? "Employee name required" : "Company name required", true);
        return;
      }
      var ytdRoot = visibleYtdRoot();
      if (ytdRoot) {
        if (ytdRoot.id === "statementPacket") {
          companyEmployees().forEach(function (emp) { saveStubToHistory(buildYtdModel(emp, emp.id === person.id)); });
        } else {
          saveStubToHistory(buildYtdModel(person, true));
        }
        renderPdf(ytdRoot, person, valueOf("payDate") || "ytd");
        return;
      }

      var model = buildStubModel();
      if (!model.companyId)  { flashButton("generatePdfBtn", "Company name required", true); return; }
      if (!model.employeeId) { flashButton("generatePdfBtn", "Employee name required", true); return; }
      if (!model.payDate)    { flashButton("generatePdfBtn", "Pay date required", true); return; }

      // 1. Render the preview from the model (YTD reflects this check).
      renderStub(model);

      // 2. Persist the same model to history. No re-render; the DOM and the
      //    saved stub agree by construction.
      var saveResult = saveStubToHistory(model);
      if (!saveResult.ok) {
        flashButton("generatePdfBtn", saveResult.error || "Save failed", true);
        return;
      }

      // 3. Capture the preview to PDF. By now the DOM is final — no further
      //    state changes before html2canvas reads it.
      var packet = document.getElementById("statementPacket");
      var stubEl = (packet && !packet.hidden && packet.childElementCount)
        ? packet
        : (document.querySelector("#stmtPaper:not([hidden])") || document.querySelector(".stub-paper"));
      if (!stubEl) {
        flashButton("generatePdfBtn", "Stub not found", true);
        return;
      }
      stubEl.classList.add("pdf-rendering");

      var emp = getActiveEmployee();
      var safeName = (emp && emp.name ? emp.name : "employee")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      var filename = "paystub-" + safeName + "-" + model.payDate + ".pdf";

      var opt = pdfOptions(filename, model.statementFormat === "corporate");

      flashButton("generatePdfBtn", "Rendering\u2026", false);

      html2pdf().set(opt).from(stubEl).save()
        .then(function () {
          stubEl.classList.remove("pdf-rendering");
          flashButton("generatePdfBtn", "PDF saved \u2713", false);
        })
        .catch(function (err) {
          stubEl.classList.remove("pdf-rendering");
          console.error("PDF generation failed:", err);
          flashButton("generatePdfBtn", "PDF failed", true);
        });
    } catch (err) {
      console.error("generatePDF error:", err);
      flashButton("generatePdfBtn", "PDF failed", true);
    }
  }

  // ===========================================================================
  // Export / Import JSON
  // ===========================================================================
  function exportJSON() {
    var payload = {
      exportedAt: new Date().toISOString(),
      version: 1,
      companies: companies,
      employees: employees,
      stubs: stubs
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "paystub-pal-backup-" + toInputDate(new Date()) + ".json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 500);
    flashButton("exportBtn", "Exported \u2713", false);
  }

  function importJSON(e) {
    var file = e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function (ev) {
      try {
        var data = JSON.parse(ev.target.result);
        if (!data || typeof data !== "object") throw new Error("Invalid JSON");

        var mode = window.confirm(
          "Import " +
          (Array.isArray(data.companies) ? data.companies.length : 0) + " companies, " +
          (Array.isArray(data.employees) ? data.employees.length : 0) + " employees, " +
          (Array.isArray(data.stubs) ? data.stubs.length : 0) + " stubs.\n\n" +
          "OK = Merge (keep existing, add/replace by ID)\n" +
          "Cancel = Abort"
        );
        if (!mode) return;

        if (Array.isArray(data.companies)) companies = mergeById(companies, data.companies);
        if (Array.isArray(data.employees)) employees = mergeById(employees, data.employees);
        if (Array.isArray(data.stubs))     stubs     = mergeById(stubs,     data.stubs);
        saveData(STORAGE_KEYS.companies, companies);
        saveData(STORAGE_KEYS.employees, employees);
        saveData(STORAGE_KEYS.stubs,     stubs);

        if (!activeCompanyId && companies.length) {
          activeCompanyId = companies[0].id;
          saveString(STORAGE_KEYS.activeCompanyId, activeCompanyId);
        }
        hydrateCompanySelect();
        hydrateEmployeeSelect();
        updateContext();
        generateStub();
        flashButton("importBtn", "Imported \u2713", false);
      } catch (err) {
        console.error("importJSON failed:", err);
        flashButton("importBtn", "Import failed", true);
        window.alert("Could not import that file. It should be a paystub-pal JSON export.");
      } finally {
        e.target.value = "";
      }
    };
    reader.readAsText(file);
  }

  function mergeById(existing, incoming) {
    var byId = {};
    existing.forEach(function (x) { byId[x.id] = x; });
    incoming.forEach(function (x) { if (x && x.id) byId[x.id] = x; });
    return Object.keys(byId).map(function (k) { return byId[k]; });
  }

  // ===========================================================================
  // Context indicator
  // ===========================================================================
  function updateContext() {
    var c = getActiveCompany();
    var emp = getActiveEmployee();
    var line = document.getElementById("contextLine");
    var sub = document.getElementById("fsEmployeeSub");

    if (!c) {
      line.hidden = true;
      sub.textContent = "";
      return;
    }
    line.hidden = false;
    var parts = ["<strong>" + esc(c.name) + "</strong>"];
    if (emp) parts.push("<strong>" + esc(emp.name) + "</strong>");
    line.innerHTML = parts.join(" &rsaquo; ");
    sub.textContent = "under " + c.name;
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================
  function genId() {
    try {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
      }
    } catch (_) { /* fall through */ }
    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function flashButton(id, text, isError) {
    var btn = document.getElementById(id);
    if (!btn) return;
    if (btn.dataset.flashOriginal == null) btn.dataset.flashOriginal = btn.textContent;
    btn.textContent = text;
    btn.classList.toggle("is-error",   !!isError);
    btn.classList.toggle("is-success", !isError);
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(function () {
      btn.textContent = btn.dataset.flashOriginal;
      btn.classList.remove("is-error", "is-success");
    }, 1600);
  }

  function toInputDate(date) {
    var y = date.getFullYear();
    var m = String(date.getMonth() + 1).padStart(2, "0");
    var d = String(date.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + d;
  }

  function yearFromInputDate(raw) {
    if (!raw) return null;
    var parts = String(raw).split("-");
    if (parts.length !== 3) return null;
    return Number(parts[0]) || null;
  }

  function readableDate(raw) {
    if (!raw) return "--";
    var parts = String(raw).split("-");
    if (parts.length !== 3) return "--";
    var yy = parts[0].slice(-2);
    return parts[1] + "/" + parts[2] + "/" + yy;
  }

  function readableDateFull(raw) {
    if (!raw) return "—";
    var parts = String(raw).split("-");
    if (parts.length !== 3) return "—";
    return parts[1] + "/" + parts[2] + "/" + parts[0];
  }

  function percentage(base, rate) {
    return Math.max(0, base) * (Math.max(0, rate) / 100);
  }

  function cents(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function formatMoney(n) {
    return Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatHours(n) { return Number(n || 0).toFixed(4); }
  function formatRate(n)  { return Number(n || 0).toFixed(2); }

  function formatSsn(last4) {
    var digits = String(last4 || "").replace(/\D/g, "").slice(-4);
    if (digits.length < 4) digits = digits.padStart(4, "-");
    return "xxx-xx-" + digits;
  }

  function valueOf(id) {
    var el = document.getElementById(id);
    return el ? (el.value || "").trim() : "";
  }

  function numberOf(id, fallback) {
    var el = document.getElementById(id);
    if (!el) return fallback || 0;
    var v = Number(el.value);
    return Number.isFinite(v) ? v : (fallback || 0);
  }

  function num(v) { var n = Number(v); return Number.isFinite(n) ? n : 0; }

  function setText(id, value) {
    var el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function renderSelect(selectEl, list, placeholder) {
    selectEl.innerHTML = "";
    var base = document.createElement("option");
    base.value = "";
    base.textContent = placeholder;
    selectEl.appendChild(base);
    list.forEach(function (r) {
      var opt = document.createElement("option");
      opt.value = r.id;
      opt.textContent = r.name;
      selectEl.appendChild(opt);
    });
  }

  function loadData(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) { return []; }
  }

  function saveData(key, payload) {
    try { localStorage.setItem(key, JSON.stringify(payload)); }
    catch (err) { console.warn("localStorage write failed for " + key + ":", err); }
  }

  function loadString(key) {
    try { return localStorage.getItem(key) || ""; }
    catch (_) { return ""; }
  }

  function saveString(key, value) {
    try { localStorage.setItem(key, value || ""); }
    catch (err) { console.warn("localStorage write failed for " + key + ":", err); }
  }

})();
