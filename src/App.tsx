import {useEffect, useMemo, useState, useRef} from 'react';
import { extractLinesFromPdf } from './utils/pdfReader';
import { parseRbcTransactions, type Transaction } from './utils/rbcParser';
import { detectStatementType } from './utils/detectStatementType';
import { parseCibcCreditCard } from './utils/cibcCreditCard';
import {
  clearSavedTransactions,
  saveTransactions,
  loadBudgets,
  loadCategoryRules,
  loadSavedTransactions,
  OFFICIAL_CATEGORIES,
  saveBudgetLimit,
  saveCategoryRule,
  updateTransactionCategoryInDb,
  type CategoryBudget,
} from './utils/db';

const CATEGORIES = [...OFFICIAL_CATEGORIES, 'Hypothèque', 'Taxes Municipales', 'Déneigement'];

const MONTHS_FR = [
  'janv.',
  'févr.',
  'mars',
  'avr.',
  'mai',
  'juin',
  'juil.',
  'août',
  'sept.',
  'oct.',
  'nov.',
  'déc.',
];

function formatCad(n: number, signed = false): string {
  const abs = Math.abs(n).toLocaleString('fr-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const isNeg = Object.is(Math.sign(n), -1);
  if (isNeg) return '-' + abs + ' $';
  if (signed && Math.sign(n) === 1) return '+' + abs + ' $';
  return abs + ' $';
}
function formatTxDate(tx: Transaction): string {
  const raw = (tx.date ?? '').trim();
  if (!raw) return '—';

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const day = Number.parseInt(isoMatch[3], 10);
    const monthIndex = Number.parseInt(isoMatch[2], 10) - 1;
    const year = isoMatch[1];
    if (monthIndex >= 0 && monthIndex < 12) {
      return `${day} ${MONTHS_FR[monthIndex]} ${year}`;
    }
  }

  return raw;
}

function normalizeMerchantKey(description: string): string {
  return description
    .toLowerCase()
    .replace(/[#*]\s*[a-z0-9-]+$/i, '')
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPeriodLabel(tx: Transaction): string {
  const match = tx.id.match(/^cibc-(.+?)-\d+-/i);
  if (match && match[1]) {
    const raw = match[1].replace(/_/g, ' ').trim();
    const dateRangeMatch = raw.match(
      /((?:\d{1,2}\s+)?(?:janv?|févr?|mars|avr|mai|juin|juil|août|sept?|oct|nov|déc)\w*\s+\d{1,2}(?:\s+\d{4})?\s+au\s+(?:\d{1,2}\s+)?(?:janv?|févr?|mars|avr|mai|juin|juil|août|sept?|oct|nov|déc)\w*\s+\d{1,2}(?:\s+\d{4})?)/i
    );
    if (dateRangeMatch && dateRangeMatch[1]) {
      return dateRangeMatch[1].trim();
    }
    if (raw.length > 32) {
      return `${raw.slice(0, 29).trim()}…`;
    }
    return raw;
  }
  if (tx.id.toLowerCase().startsWith('cibc-')) {
    return 'Carte CIBC';
  }
  return 'Relevé RBC';
}



function extractYearMonth(dateStr: string): string {
  const raw = String(dateStr ?? '').trim();
  const iso = /^(\d{4})-(\d{2})/.exec(raw);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (slash) {
    const a = Number.parseInt(slash[1], 10);
    const b = Number.parseInt(slash[2], 10);
    const month = a > 12 ? b : a;
    return `${slash[3]}-${String(month).padStart(2, '0')}`;
  }
  const lower = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const frMonths = ['janvier','fevrier','mars','avril','mai','juin','juillet','aout','septembre','octobre','novembre','decembre'];
  const yr = /\b(20\d{2})\b/.exec(lower);
  const mIdx = frMonths.findIndex((m) => lower.includes(m));
  if (yr && mIdx >= 0) return `${yr[1]}-${String(mIdx + 1).padStart(2, '0')}`;
  return '';
}

function formatMonthLabel(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  return d.toLocaleDateString("fr-CA", { month: "long", year: "numeric" });
}

export default function App() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const hasLoadedInitialTxRef = useRef(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [compareMode, setCompareMode] = useState<'month' | 'year'>('month');
  const [periodA, setPeriodA] = useState<string>('');
  const [periodB, setPeriodB] = useState<string>('');

  const toggleAllSections = (collapse: boolean) => setCollapsedSections(collapse ? { summary: true, merchants: true, statements: true, evolution: true, transactions: true } : { summary: false, merchants: false, statements: false, evolution: false, transactions: false });
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const toggleMonth = (m: string) => setCollapsedMonths((prev) => ({ ...prev, [m]: !prev[m] }));
  const toggleSection = (key: string) => setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  const [budgets, setBudgets] = useState<CategoryBudget[]>([]);
  const [categoryRules, setCategoryRules] = useState<Record<string, string>>({});
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('Toutes');
  const [typeFilter, setTypeFilter] = useState<'all' | 'expenses' | 'deposits'>('all');
  const [periodFilter, setPeriodFilter] = useState<string>('Toutes');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<'order' | 'amount-desc' | 'amount-asc' | 'date'>('order');
  const [status, setStatus] = useState<string>('Chargement des données locales...');

  useEffect(() => {
    async function init() {
      try {
        const [savedTx, savedBudgets, savedRules] = await Promise.all([
          loadSavedTransactions(),
          loadBudgets(),
          loadCategoryRules(),
        ]);
        setTransactions(savedTx);
        hasLoadedInitialTxRef.current = true;
        setBudgets(savedBudgets);
        setCategoryRules(savedRules);
        const ruleCount = Object.keys(savedRules).length;
        setStatus(
          savedTx.length > 0
            ? `${savedTx.length} transactions chargées depuis IndexedDB (${ruleCount} règle(s) apprise(s), 100 % local).`
            : 'Choisissez un ou plusieurs relevés PDF RBC ou carte de crédit CIBC (100 % local).'
        );
      } catch (err) {
        console.error(err);
        hasLoadedInitialTxRef.current = true;
        setStatus('Erreur lors de l’ouverture du stockage local IndexedDB.');
      }
    }
    init();
  }, []);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length === 0) return;

    setStatus(`Analyse de ${files.length} relevé(s) et application de vos règles en cours...`);
    try {
      const existingIds = new Set(transactions.map((t) => t.id));
      const collectedNewOnes: Transaction[] = [];
      let autoCategorizedCount = 0;

      for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
        const file = files[fileIdx];
        const batchId = `batch-${Date.now()}-${fileIdx}`;
        const extracted = await extractLinesFromPdf(file);
        const fullText = extracted.map((l) => l.text).join('\n');
        const statementType = detectStatementType(fullText);

        console.log('=== TYPE DÉTECTÉ ===', file.name, '->', statementType);

        const parsed =
          statementType === 'cibc-credit'
            ? parseCibcCreditCard(extracted)
            : parseRbcTransactions(extracted);

        for (const tx of parsed) {
          if (!existingIds.has(tx.id)) {
            existingIds.add(tx.id);
            const merchantKey = normalizeMerchantKey(tx.description);
            const learnedCategory = categoryRules[merchantKey];
            if (learnedCategory && learnedCategory !== tx.category) {
              autoCategorizedCount += 1;
            }
            collectedNewOnes.push({
              ...tx,
              category: learnedCategory ?? tx.category,
              sourceBatchId: batchId,
              sourceFileName: file.name,
            });
          }
        }
      }

      const updatedAll = [...transactions, ...collectedNewOnes];
      setTransactions(updatedAll);
      setStatus(
        `${collectedNewOnes.length} nouvelle(s) transaction(s) ajoutée(s) depuis ${files.length} fichier(s), dont ${autoCategorizedCount} classée(s) automatiquement (${updatedAll.length} au total dans IndexedDB).`
      );
    } catch (error) {
      console.error(error);
      setStatus('Erreur lors de la lecture des PDF.');
    } finally {
      event.target.value = '';
    }
  }

  async function handleCategoryChange(id: string, newCategory: string) {
    const targetTx = transactions.find((tx) => tx.id === id);
    if (!targetTx) return;

    const merchantKey = normalizeMerchantKey(targetTx.description);
    const updatedRules = merchantKey
      ? { ...categoryRules, [merchantKey]: newCategory }
      : categoryRules;

    if (merchantKey) {
      setCategoryRules(updatedRules);
      await saveCategoryRule(merchantKey, newCategory);
    }

    const matchingIds: string[] = [];
    setTransactions((prev) =>
      prev.map((tx) => {
        const txKey = normalizeMerchantKey(tx.description);
        if (tx.id === id || (merchantKey && txKey === merchantKey)) {
          matchingIds.push(tx.id);
          return { ...tx, category: newCategory };
        }
        return tx;
      })
    );

    await Promise.all(
      matchingIds.map((txId) => updateTransactionCategoryInDb(txId, newCategory))
    );
  }

  const [budgetDrafts, setBudgetDrafts] = useState<Record<string, string>>({});

  async function handleBudgetChange(category: string, valueStr: string) {
    setBudgetDrafts((prev) => ({ ...prev, [category]: valueStr }));
    const numeric = Number(valueStr);
    const safeLimit = valueStr.trim() === '' || Number.isNaN(numeric) ? 0 : Math.max(0, numeric);
    setBudgets((prev) => {
      const exists = prev.some((b) => b.category === category);
      if (exists) {
        return prev.map((b) => (b.category === category ? { ...b, monthlyLimit: safeLimit } : b));
      }
      return [...prev, { category, monthlyLimit: safeLimit }];
    });
    await saveBudgetLimit(category, safeLimit);
  }
    async function handleClearAll() {
    await clearSavedTransactions();
    setTransactions([]);
    setPeriodFilter('Toutes');
    setSearchQuery('');
    setStatus('Toutes les transactions locales ont été effacées (vos règles apprises sont conservées).');
  }

  const isCreditCat = (cat?: string) =>
    (cat || '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') === 'paiement credit';

  
  useEffect(() => {
    if (!hasLoadedInitialTxRef.current) return;
    void saveTransactions(transactions);
  }, [transactions]);

  const totalExpenses = useMemo(
    () =>
      transactions
        .filter((t) => t.amount < 0 && !isCreditCat(t.category))
        .reduce((sum, t) => sum + Math.abs(t.amount), 0),
    [transactions]
  );

  const totalDeposits = useMemo(
    () =>
      transactions
        .filter((t) => t.amount > 0 && !isCreditCat(t.category))
        .reduce((sum, t) => sum + t.amount, 0),
    [transactions]
  );

  const summaryByCategory = useMemo(() => {
    const spentMap = new Map<string, number>();
    for (const tx of transactions) {
      if (tx.amount < 0) {
        spentMap.set(tx.category, (spentMap.get(tx.category) ?? 0) + Math.abs(tx.amount));
      }
    }

    const knownCategories = new Set(budgets.map((b) => b.category));
    const allExpenseCategories = [
      ...budgets.filter((b) => b.category !== 'Dépôts / Revenus').map((b) => b.category),
      ...CATEGORIES.filter((c) => c !== 'Dépôts / Revenus' && !knownCategories.has(c)),
      ...Array.from(spentMap.keys()).filter(
        (c) => c !== 'Dépôts / Revenus' && !knownCategories.has(c) && !CATEGORIES.includes(c as (typeof CATEGORIES)[number])
      ),
    ];

    const uniqueCategories = Array.from(new Set(allExpenseCategories));

    return uniqueCategories.map((category) => {      const activeMonths = new Set(
        transactions
          .filter((tx) => tx.amount < 0 && (tx.category || 'Autres') === category)
          .map((tx) => {
            const raw = String(tx.date ?? '').trim();
            const iso = /^(\d{4})-(\d{2})/.exec(raw);
            if (iso) return `${iso[1]}-${iso[2]}`;
            const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
            if (slash) {
              const a = Number.parseInt(slash[1], 10);
              const b = Number.parseInt(slash[2], 10);
              const month = a > 12 ? b : a;
              return `${slash[3]}-${String(month).padStart(2, '0')}`;
            }
            const lower = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const frMonths = ['janv','fevr','mars','avr','mai','juin','juil','aout','sept','oct','nov','dec'];
            const yr = /\b(20\d{2})\b/.exec(lower);
            const mIdx = frMonths.findIndex((m) => lower.includes(m));
            if (mIdx >= 0) return `${yr ? yr[1] : 'period'}-${String(mIdx + 1).padStart(2, '0')}`;
            const periodLabel = extractPeriodLabel(tx);
            return periodLabel ? `period:${periodLabel}` : '';
          })
          .filter(Boolean)
      );
      const monthCount = Math.max(1, activeMonths.size);

      const budgetObj = budgets.find((b) => b.category === category);
      const monthlyLimit = budgetObj ? budgetObj.monthlyLimit : 0;
      const spent = spentMap.get(category) ?? 0;
      const monthlyAvg = spent / monthCount;
      const remaining = monthlyLimit - monthlyAvg;
      const budgetRatio = monthlyLimit > 0 ? Math.min(100, (monthlyAvg / monthlyLimit) * 100) : 0;
      const shareOfExpenses = totalExpenses > 0 ? (spent / totalExpenses) * 100 : 0;

      return {
        category,
        spent,
        monthlyLimit,
        remaining,
        budgetRatio,
        shareOfExpenses,
        monthCount,
        monthlyAvg: spent / monthCount,
      };
    });
  }, [transactions, budgets, totalExpenses]);

      const isCreditPaymentCategory = (category?: string) => {
    const normalized = (category || '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    return normalized === 'paiement credit' || normalized === 'paiement carte credit';
  };

  const isExcludedTransfer = (tx: { description?: string; category?: string }) =>
    isCreditPaymentCategory(tx.category);

  const activeTransactions = useMemo(
    () => transactions.filter((tx) => !isExcludedTransfer(tx)),
    [transactions]
  );

  const categoryEvolution = useMemo(() => {
    const monthSet = new Set<string>();
    const catMonthMap = new Map<string, Map<string, number>>();

    for (const tx of transactions) {
      if (tx.amount < 0) {
        const ym = extractYearMonth(tx.date);
        if (!ym) continue;
        const cat = tx.category || 'Autres';
        if (cat === 'Dépôts / Revenus') continue;
        monthSet.add(ym);
        if (!catMonthMap.has(cat)) catMonthMap.set(cat, new Map<string, number>());
        const mMap = catMonthMap.get(cat)!;
        mMap.set(ym, (mMap.get(ym) ?? 0) + Math.abs(tx.amount));
      }
    }

    const months = Array.from(monthSet).sort();
    const budgetMap = new Map<string, number>(budgets.map((b) => [b.category, b.monthlyLimit]));

    const categories = Array.from(
      new Set([
        ...summaryByCategory.map((r) => r.category),
        ...Array.from(catMonthMap.keys()),
      ])
    );

    const rows = categories.map((category) => {
      const mMap = catMonthMap.get(category) ?? new Map<string, number>();
      const monthlyLimit = budgetMap.get(category) ?? 0;
      const values = months.map((m) => mMap.get(m) ?? 0);
      const nonZeroMonths = values.filter((v) => v > 0);
      const lastNonZero = nonZeroMonths.length > 0 ? nonZeroMonths[nonZeroMonths.length - 1] : 0;
      const prevNonZero = nonZeroMonths.length > 1 ? nonZeroMonths[nonZeroMonths.length - 2] : 0;
      const deltaPct = prevNonZero > 0 ? ((lastNonZero - prevNonZero) / prevNonZero) * 100 : null;
      const total = values.reduce((acc, v) => acc + v, 0);

      return {
        category,
        monthlyLimit,
        values,
        total,
        lastNonZero,
        deltaPct,
      };
    });

    return { months, rows };
  }, [transactions, budgets, summaryByCategory]);
  const [selectedEvolutionCat, setSelectedEvolutionCat] = useState<string>('ALL');
  const [chartMode, setChartMode] = useState<'bars' | 'line'>('bars');
  const [compareMonthA, setCompareMonthA] = useState<string>('');
  const [compareMonthB, setCompareMonthB] = useState<string>('');
  const [autoRules, setAutoRules] = useState<Array<{ id: string; keyword: string; category: string }>>(() => {
    try {
      const raw = localStorage.getItem('budget_auto_category_rules_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [ruleKeyword, setRuleKeyword] = useState<string>('');
  const [ruleCategory, setRuleCategory] = useState<string>('Alimentation');
  const [backupStatusMessage, setBackupStatusMessage] = useState<string>('');

  const topMerchants = useMemo(() => {
    const map = new Map<string, { description: string; count: number; totalSpent: number }>();
    for (const tx of transactions) {
      if (tx.amount < 0) {
        const key = tx.description.trim();
        const existing = map.get(key) ?? { description: key, count: 0, totalSpent: 0 };
        existing.count += 1;
        existing.totalSpent += Math.abs(tx.amount);
        map.set(key, existing);
      }
    }
    return Array.from(map.values())
      .sort((a, b) => b.totalSpent - a.totalSpent)
      .slice(0, 10)
      .map((item) => ({
        ...item,
        shareOfExpenses: totalExpenses > 0 ? (item.totalSpent / totalExpenses) * 100 : 0,
      }));
  }, [transactions, totalExpenses]);

  const availablePeriods = useMemo(() => {
    const set = new Set<string>();
    for (const tx of transactions) {
      set.add(extractPeriodLabel(tx));
    }
    return Array.from(set);
  }, [transactions]);

  const summaryByPeriod = useMemo(() => {
    const map = new Map<
      string,
      { period: string; count: number; expenses: number; deposits: number }
    >();
    for (const tx of transactions) {
      const period = extractPeriodLabel(tx);
      const current = map.get(period) ?? { period, count: 0, expenses: 0, deposits: 0 };
      current.count += 1;
      if (tx.amount < 0) {
        current.expenses += Math.abs(tx.amount);
      } else {
        current.deposits += tx.amount;
      }
      map.set(period, current);
    }
    return Array.from(map.values());
  }, [transactions]);

  const visibleTransactions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const filtered = transactions.filter((t) => {
      if (selectedCategoryFilter !== 'Toutes' && t.category !== selectedCategoryFilter) {
        return false;
      }
      if (typeFilter === 'expenses' && t.amount >= 0) {
        return false;
      }
      if (typeFilter === 'deposits' && t.amount <= 0) {
        return false;
      }
      if (periodFilter !== 'Toutes' && extractPeriodLabel(t) !== periodFilter) {
        return false;
      }
      if (q) {
        const hay = t.description.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sortBy === 'amount-desc') {
      return [...filtered].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    }
    if (sortBy === 'amount-asc') {
      return [...filtered].sort((a, b) => Math.abs(a.amount) - Math.abs(b.amount));
    }
    if (sortBy === 'date') {
      return [...filtered].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '', 'fr'));
    }
    return filtered;
  }, [transactions, selectedCategoryFilter, typeFilter, periodFilter, searchQuery, sortBy]);

  function handleExportCsv() {
    const rowsToExport = visibleTransactions.length > 0 ? visibleTransactions : transactions;
    if (rowsToExport.length === 0) return;

    const escapeCsv = (val: string | number) => {
      const str = String(val).split('"').join('""');
      return `"${str}"`;
    };

    const header = ['Période / Relevé', 'Date', 'Description', 'Montant ($)', 'Catégorie']
      .map(escapeCsv)
      .join(';');

    const lines = rowsToExport.map((tx) =>
      [
        extractPeriodLabel(tx),
        tx.date ?? formatTxDate(tx),
        tx.description,
        tx.amount.toFixed(2).replace('.', ','),
        tx.category,
      ]
        .map(escapeCsv)
        .join(';')
    );

    const csvContent = '﻿' + [header, ...lines].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `budget-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <main
      style={{
        maxWidth: 1120,
        margin: '2rem auto',
        padding: '0 1rem',
        fontFamily: 'system-ui, sans-serif',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
  <h1 style={{ margin: 0 }}>Budget PDF Local</h1>
  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
    <button type="button" onClick={() => toggleAllSections(true)} style={{ padding: '0.3rem 0.65rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff' }}>Tout réduire</button>
    <button type="button" onClick={() => toggleAllSections(false)} style={{ padding: '0.3rem 0.65rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff' }}>Tout développer</button>
  </div>
</div>
      <p>{status}</p>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '1rem',
          alignItems: 'center',
          marginBottom: '1.5rem',
        }}
      >
        <input type="file" accept="application/pdf" multiple onChange={handleFileChange} />
        {categoryEvolution.months.length > 0 && (() => {
        const latestMonth = categoryEvolution.months[categoryEvolution.months.length - 1];
        const parts = latestMonth.split('-').map(Number);
        const year = parts[0] || new Date().getFullYear();
        const monthIndex = (parts[1] || 1) - 1;
        const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
        const now = new Date();
        const isCurrentCalendarMonth = now.getFullYear() === year && now.getMonth() === monthIndex;
        const elapsedDays = isCurrentCalendarMonth
          ? Math.max(1, Math.min(daysInMonth, now.getDate()))
          : daysInMonth;
        const factor = daysInMonth / elapsedDays;

        const latestIdx = categoryEvolution.months.length - 1;
        const currentMonthTotal = categoryEvolution.rows.reduce(
          (sum, r) => sum + (r.values[latestIdx] ?? 0),
          0
        );
        const projectedTotal = currentMonthTotal * factor;

        const trackedRows = categoryEvolution.rows
          .filter((r) => r.monthlyLimit > 0)
          .map((r) => {
            const spent = r.values[latestIdx] ?? 0;
            const projected = spent * factor;
            const ratio = spent / r.monthlyLimit;
            const remaining = r.monthlyLimit - spent;
            return {
              category: r.category,
              spent,
              projected,
              limit: r.monthlyLimit,
              ratio,
              remaining,
            };
          });

        return (
          <section style={{ marginBottom: '1.5rem' }}>
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
                background: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  flexWrap: 'wrap',
                  gap: '0.75rem',
                  marginBottom: '0.75rem',
                }}
              >
                <h2 style={{ margin: 0 }}>Projection de fin de mois et enveloppes ({formatMonthLabel(latestMonth)})</h2>
                <span style={{ fontSize: '0.9rem', color: '#475569' }}>
                  Rythme : <strong>{formatCad(currentMonthTotal / elapsedDays)} / j</strong> · Projection estimée :{' '}
                  <strong style={{ color: '#0f172a' }}>{formatCad(projectedTotal)}</strong>
                </span>
              </div>

              {trackedRows.length === 0 ? (
                <p style={{ margin: 0, color: '#64748b', fontSize: '0.9rem' }}>
                  Définissez des limites budgétaires mensuelles sur vos catégories pour suivre vos enveloppes et alertes.
                </p>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '0.75rem' }}>
                  {trackedRows.map((item) => {
                    const isOver = item.spent > item.limit;
                    const isNear = !isOver && item.ratio >= 0.8;
                    const accent = isOver ? '#dc2626' : isNear ? '#d97706' : '#16a34a';
                    const statusLabel = isOver
                      ? `Dépassé de ${formatCad(Math.abs(item.remaining))}`
                      : isNear
                        ? `Alerte ≥ 80 % · Reste ${formatCad(item.remaining)}`
                        : `Reste ${formatCad(item.remaining)}`;

                    return (
                      <div
                        key={item.category}
                        style={{
                          border: '1px solid #e2e8f0',
                          borderLeft: `4px solid ${accent}`,
                          borderRadius: '8px',
                          padding: '0.65rem 0.75rem',
                          background: '#f8fafc',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600, fontSize: '0.92rem' }}>
                          <span>{item.category}</span>
                          <span style={{ color: accent }}>{Math.round(item.ratio * 100)} %</span>
                        </div>
                        <div style={{ fontSize: '0.82rem', color: '#475569', marginTop: '0.25rem' }}>
                          {formatCad(item.spent)} / {formatCad(item.limit)} · Proj. {formatCad(item.projected)}
                        </div>
                        <div style={{ fontSize: '0.8rem', fontWeight: 600, color: accent, marginTop: '0.25rem' }}>
                          {statusLabel}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        );
      })()}

      {categoryEvolution.months.length >= 2 && (() => {
        const months = categoryEvolution.months;
        const defaultA = months[Math.max(0, months.length - 2)];
        const defaultB = months[months.length - 1];
        const monthA = months.includes(compareMonthA) ? compareMonthA : defaultA;
        const monthB = months.includes(compareMonthB) ? compareMonthB : defaultB;
        const idxA = months.indexOf(monthA);
        const idxB = months.indexOf(monthB);

        const rows = categoryEvolution.rows.map((r) => {
          const valA = idxA >= 0 ? (r.values[idxA] ?? 0) : 0;
          const valB = idxB >= 0 ? (r.values[idxB] ?? 0) : 0;
          const diffCad = valB - valA;
          const diffPct = valA > 0 ? ((valB - valA) / valA) * 100 : null;
          return {
            category: r.category,
            valA,
            valB,
            diffCad,
            diffPct,
          };
        });

        const totalA = rows.reduce((s, x) => s + x.valA, 0);
        const totalB = rows.reduce((s, x) => s + x.valB, 0);
        const totalDiffCad = totalB - totalA;
        const totalDiffPct = totalA > 0 ? ((totalB - totalA) / totalA) * 100 : null;

        const formatSignedCad = (n: number) =>
          `${n > 0 ? '+' : n < 0 ? '-' : ''}${formatCad(Math.abs(n))}`;

        const formatSignedPct = (pct: number | null) => {
          if (pct === null || Number.isNaN(pct)) return '—';
          return `${pct > 0 ? '+' : pct < 0 ? '-' : ''}${Math.abs(pct).toFixed(1)} %`;
        };

        const getDiffColor = (diff: number) =>
          diff > 0 ? '#dc2626' : diff < 0 ? '#16a34a' : '#475569';

        return (
          <section style={{ marginBottom: '1.5rem' }}>
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
                background: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.75rem',
                  marginBottom: '0.85rem',
                }}
              >
                <h2 style={{ margin: 0 }}>Comparaison période contre période</h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.9rem' }}>
                    <span>Base (A) :</span>
                    <select
                      value={monthA}
                      onChange={(e) => setCompareMonthA(e.target.value)}
                      style={{ padding: '0.25rem 0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                    >
                      {months.map((m) => (
                        <option key={m} value={m}>
                          {formatMonthLabel(m)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.9rem' }}>
                    <span>Comparé (B) :</span>
                    <select
                      value={monthB}
                      onChange={(e) => setCompareMonthB(e.target.value)}
                      style={{ padding: '0.25rem 0.45rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                    >
                      {months.map((m) => (
                        <option key={m} value={m}>
                          {formatMonthLabel(m)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>

              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}>
                      <th style={{ padding: '0.5rem' }}>Catégorie</th>
                      <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {formatMonthLabel(monthA)}
                      </th>
                      <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {formatMonthLabel(monthB)}
                      </th>
                      <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        Écart (CAD)
                      </th>
                      <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        Variation (%)
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.category} style={{ borderBottom: '1px solid #e2e8f0' }}>
                        <td style={{ padding: '0.5rem', fontWeight: 500 }}>{row.category}</td>
                        <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                          {formatCad(row.valA)}
                        </td>
                        <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                          {formatCad(row.valB)}
                        </td>
                        <td
                          style={{
                            padding: '0.5rem',
                            textAlign: 'right',
                            fontVariantNumeric: 'tabular-nums',
                            fontWeight: 600,
                            color: getDiffColor(row.diffCad),
                          }}
                        >
                          {formatSignedCad(row.diffCad)}
                        </td>
                        <td
                          style={{
                            padding: '0.5rem',
                            textAlign: 'right',
                            fontVariantNumeric: 'tabular-nums',
                            fontWeight: 600,
                            color: getDiffColor(row.diffCad),
                          }}
                        >
                          {formatSignedPct(row.diffPct)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr style={{ borderTop: '2px solid #cbd5e1', fontWeight: 700, background: '#f8fafc' }}>
                      <td style={{ padding: '0.5rem' }}>Total</td>
                      <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {formatCad(totalA)}
                      </td>
                      <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                        {formatCad(totalB)}
                      </td>
                      <td
                        style={{
                          padding: '0.5rem',
                          textAlign: 'right',
                          fontVariantNumeric: 'tabular-nums',
                          color: getDiffColor(totalDiffCad),
                        }}
                      >
                        {formatSignedCad(totalDiffCad)}
                      </td>
                      <td
                        style={{
                          padding: '0.5rem',
                          textAlign: 'right',
                          fontVariantNumeric: 'tabular-nums',
                          color: getDiffColor(totalDiffCad),
                        }}
                      >
                        {formatSignedPct(totalDiffPct)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          </section>
        );
      })()}

      {(() => {
        const availableCategories = Array.from(
          new Set([
            ...categoryEvolution.rows.map((r) => r.category),
            ...transactions.map((tx) => tx.category).filter(Boolean),
            'Alimentation',
            'Transport',
            'Logement',
            'Dépenses personnelle',
            'Santé',
            'Abonnements',
            'Paiement crédit',
          ])
        ).filter(Boolean);

        const persistRules = (next: Array<{ id: string; keyword: string; category: string }>) => {
          setAutoRules(next);
          try {
            localStorage.setItem('budget_auto_category_rules_v1', JSON.stringify(next));
          } catch {
            // ignore storage quota errors
          }
        };

        const handleAddRule = (e: React.FormEvent) => {
          e.preventDefault();
          const kw = ruleKeyword.trim();
          const cat = ruleCategory.trim();
          if (!kw || !cat) return;
          const next = [
            ...autoRules.filter((r) => r.keyword.toLowerCase() !== kw.toLowerCase()),
            { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, keyword: kw, category: cat },
          ];
          persistRules(next);
          setRuleKeyword('');
        };

        const handleRemoveRule = (id: string) => {
          persistRules(autoRules.filter((r) => r.id !== id));
        };

        const applyRulesToTransactions = async () => {
          if (autoRules.length === 0 || transactions.length === 0) return;
          const norm = (s: string) =>
            s
              .toLowerCase()
              .normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '')
              .trim();
          let updatedCount = 0;
          const nextTransactions = transactions.map((tx) => {
            const desc = norm(tx.description || '');
            const matched = autoRules.find((r) => {
              const kw = norm(r.keyword || '');
              return kw.length > 0 && desc.includes(kw);
            });
            if (matched && tx.category !== matched.category) {
              updatedCount += 1;
              return { ...tx, category: matched.category };
            }
            return tx;
          });
          setTransactions(nextTransactions);
          await saveTransactions(nextTransactions);
          setStatus(
            updatedCount > 0
              ? `${updatedCount} transaction(s) mise(s) à jour selon vos ${autoRules.length} règle(s) et enregistrée(s) dans IndexedDB.`
              : `Aucune transaction supplémentaire à modifier (${autoRules.length} règle(s) vérifiée(s)).`
          );
        };

        return (
          <section style={{ marginBottom: '1.5rem' }}>
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
                background: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.75rem',
                  marginBottom: '0.85rem',
                }}
              >
                <h2 style={{ margin: 0 }}>Règles de catégorisation automatique</h2>
                <button
                  type="button"
                  onClick={applyRulesToTransactions}
                  disabled={autoRules.length === 0 || transactions.length === 0}
                  style={{
                    padding: '0.4rem 0.75rem',
                    borderRadius: '6px',
                    border: '1px solid #0f766e',
                    background: autoRules.length > 0 && transactions.length > 0 ? '#0f766e' : '#cbd5e1',
                    color: '#fff',
                    fontWeight: 600,
                    cursor: autoRules.length > 0 && transactions.length > 0 ? 'pointer' : 'not-allowed',
                  }}
                >
                  Appliquer aux transactions ({autoRules.length})
                </button>
              </div>

              <form
                onSubmit={handleAddRule}
                style={{
                  display: 'flex',
                  gap: '0.5rem',
                  flexWrap: 'wrap',
                  marginBottom: '0.85rem',
                }}
              >
                <input
                  type="text"
                  value={ruleKeyword}
                  onChange={(e) => setRuleKeyword(e.target.value)}
                  placeholder="Mot-clé (ex. metro, spotify, hydro)"
                  style={{
                    flex: '1 1 200px',
                    padding: '0.38rem 0.6rem',
                    borderRadius: '6px',
                    border: '1px solid #cbd5e1',
                  }}
                />
                <input
                  list="auto-rule-categories"
                  value={ruleCategory}
                  onChange={(e) => setRuleCategory(e.target.value)}
                  placeholder="Catégorie cible"
                  style={{
                    flex: '0 1 190px',
                    padding: '0.38rem 0.6rem',
                    borderRadius: '6px',
                    border: '1px solid #cbd5e1',
                  }}
                />
                <datalist id="auto-rule-categories">
                  {availableCategories.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
                <button
                  type="submit"
                  style={{
                    padding: '0.38rem 0.75rem',
                    borderRadius: '6px',
                    border: '1px solid #2563eb',
                    background: '#2563eb',
                    color: '#fff',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Ajouter la règle
                </button>
              </form>

              {autoRules.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.88rem', color: '#64748b' }}>
                  Aucune règle enregistrée. Ajoutez un mot-clé pour classer automatiquement vos transactions.
                </p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  {autoRules.map((rule) => (
                    <span
                      key={rule.id}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        padding: '0.3rem 0.6rem',
                        borderRadius: '999px',
                        background: '#f1f5f9',
                        border: '1px solid #cbd5e1',
                        fontSize: '0.85rem',
                      }}
                    >
                      <strong>{rule.keyword}</strong>
                      <span>→</span>
                      <span style={{ color: '#0f766e', fontWeight: 600 }}>{rule.category}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveRule(rule.id)}
                        aria-label={`Supprimer la règle ${rule.keyword}`}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          color: '#64748b',
                          cursor: 'pointer',
                          fontWeight: 700,
                          padding: 0,
                          lineHeight: 1,
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </section>
        );
      })()}

      {(() => {
        const triggerDownload = (content: string, filename: string, mimeType: string) => {
          const blob = new Blob(['\uFEFF' + content], { type: mimeType });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
        };

        const handleExportEvolutionCsv = () => {
          if (categoryEvolution.months.length === 0 || categoryEvolution.rows.length === 0) return;
          const escapeCsv = (v: unknown) => {
            const s = String(v ?? '');
            return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
          };
          const headers = ['Catégorie', ...categoryEvolution.months, 'Total', 'Limite mensuelle'];
          const linesCsv = [
            headers.map(escapeCsv).join(';'),
            ...categoryEvolution.rows.map((r) => {
              const rowVals = [
                r.category,
                ...categoryEvolution.months.map((_, idx) => (r.values[idx] ?? 0).toFixed(2)),
                r.total.toFixed(2),
                (r.monthlyLimit ?? 0).toFixed(2),
              ];
              return rowVals.map(escapeCsv).join(';');
            }),
          ];
          const stamp = new Date().toISOString().slice(0, 10);
          triggerDownload(linesCsv.join('\r\n'), `evolution-categories-${stamp}.csv`, 'text/csv;charset=utf-8;');
          setBackupStatusMessage('Export CSV généré.');
        };

        const collectLocalConfig = () => {
          const extraStorage: Record<string, unknown> = {};
          try {
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i);
              if (k && k !== 'budget_auto_category_rules_v1' && /budget|limit|cat/i.test(k)) {
                const raw = localStorage.getItem(k);
                if (raw !== null) {
                  try {
                    extraStorage[k] = JSON.parse(raw);
                  } catch {
                    extraStorage[k] = raw;
                  }
                }
              }
            }
          } catch {
            // ignore storage errors
          }
          return {
            exportedAt: new Date().toISOString(),
            app: 'budget-pdf-local',
            autoRules,
            localSettings: extraStorage,
          };
        };

        const handleExportConfigJson = () => {
          const payload = JSON.stringify(collectLocalConfig(), null, 2);
          const stamp = new Date().toISOString().slice(0, 10);
          triggerDownload(payload, `budget-config-${stamp}.json`, 'application/json;charset=utf-8;');
          setBackupStatusMessage('Configuration JSON sauvegardée.');
        };

        const handleImportConfigJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (!file) return;
          try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed?.autoRules)) {
              setAutoRules(parsed.autoRules);
              try {
                localStorage.setItem('budget_auto_category_rules_v1', JSON.stringify(parsed.autoRules));
              } catch {
                // ignore storage errors
              }
            }
            if (parsed?.localSettings && typeof parsed.localSettings === 'object') {
              for (const [k, v] of Object.entries(parsed.localSettings)) {
                try {
                  localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                } catch {
                  // ignore storage errors
                }
              }
            }
            setBackupStatusMessage(`Configuration restaurée depuis ${file.name}.`);
          } catch {
            setBackupStatusMessage('Fichier JSON invalide.');
          }
        };

        return (
          <section style={{ marginBottom: '1.5rem' }}>
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
                background: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.75rem',
                }}
              >
                <h2 style={{ margin: 0 }}>Export CSV et sauvegarde de configuration</h2>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    onClick={handleExportEvolutionCsv}
                    disabled={categoryEvolution.months.length === 0 || categoryEvolution.rows.length === 0}
                    style={{
                      padding: '0.4rem 0.75rem',
                      borderRadius: '6px',
                      border: '1px solid #0f766e',
                      background: '#0f766e',
                      color: '#fff',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    Exporter évolution (CSV)
                  </button>
                  <button
                    type="button"
                    onClick={handleExportConfigJson}
                    style={{
                      padding: '0.4rem 0.75rem',
                      borderRadius: '6px',
                      border: '1px solid #2563eb',
                      background: '#2563eb',
                      color: '#fff',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    Sauvegarder config (JSON)
                  </button>
                  <label
                    style={{
                      padding: '0.4rem 0.75rem',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                      background: '#f8fafc',
                      color: '#0f172a',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    Restaurer config (JSON)
                    <input
                      type="file"
                      accept="application/json,.json"
                      onChange={handleImportConfigJson}
                      style={{ display: 'none' }}
                    />
                  </label>
                </div>
              </div>
              {backupStatusMessage && (
                <p style={{ margin: '0.6rem 0 0', fontSize: '0.88rem', color: '#0f766e', fontWeight: 500 }}>
                  {backupStatusMessage}
                </p>
              )}
            </div>
          </section>
        );
      })()}

      {transactions.length > 0 && (() => {
        const isExpenseTx = (tx: Transaction): boolean => {
          const absVal = Math.abs(Number((tx as { absAmount?: number }).absAmount ?? (tx as { amount?: number }).amount ?? 0));
          if (!Number.isFinite(absVal) || absVal === 0) return false;
          return Boolean(tx.amount < 0 && tx.date);
        };

        const txAmount = (tx: Transaction): number => {
          const rawAbs = Number((tx as { absAmount?: number }).absAmount);
          if (Number.isFinite(rawAbs) && rawAbs > 0) return rawAbs;
          return Math.abs(Number((tx as { amount?: number }).amount ?? 0));
        };

        const monthKeys = Array.from(
          new Set(
            transactions
              .map((tx) => extractYearMonth(tx.date))
              .filter((ym): ym is string => Boolean(ym))
          )
        ).sort();

        const yearKeys = Array.from(
          new Set(
            monthKeys.map((ym) => ym.slice(0, 4))
          )
        ).sort();

        const availableKeys = compareMode === 'year' ? yearKeys : monthKeys;
        const effectiveA = availableKeys.includes(periodA)
          ? periodA
          : availableKeys.length >= 2
            ? availableKeys[availableKeys.length - 2]
            : availableKeys[0] ?? '';
        const effectiveB = availableKeys.includes(periodB)
          ? periodB
          : availableKeys[availableKeys.length - 1] ?? '';

        const formatKeyLabel = (key: string): string => {
          if (!key) return '—';
          return compareMode === 'year' ? `Année ${key}` : formatMonthLabel(key);
        };

        const sumByCategoryForKey = (targetKey: string): Map<string, number> => {
          const map = new Map<string, number>();
          if (!targetKey) return map;
          for (const tx of transactions) {
            if (!isExpenseTx(tx)) continue;
            const ym = extractYearMonth(tx.date);
            if (!ym) continue;
            const matchKey = compareMode === 'year' ? ym.slice(0, 4) : ym;
            if (matchKey !== targetKey) continue;
            const cat = tx.category || 'Non catégorisé';
            map.set(cat, (map.get(cat) ?? 0) + txAmount(tx));
          }
          return map;
        };

        const mapA = sumByCategoryForKey(effectiveA);
        const mapB = sumByCategoryForKey(effectiveB);
        const allCats = Array.from(new Set([...CATEGORIES, ...mapA.keys(), ...mapB.keys()])).filter(
          (c) => (mapA.get(c) ?? 0) > 0 || (mapB.get(c) ?? 0) > 0
        );

        const rows = allCats
          .map((cat) => {
            const valA = mapA.get(cat) ?? 0;
            const valB = mapB.get(cat) ?? 0;
            const diff = valB - valA;
            const pct = valA > 0 ? (diff / valA) * 100 : null;
            return { category: cat, valA, valB, diff, pct };
          })
          .sort((x, y) => Math.max(y.valA, y.valB) - Math.max(x.valA, x.valB));

        const totalA = rows.reduce((s, r) => s + r.valA, 0);
        const totalB = rows.reduce((s, r) => s + r.valB, 0);
        const totalDiff = totalB - totalA;
        const totalPct = totalA > 0 ? (totalDiff / totalA) * 100 : null;

        return (
          <section style={{ marginBottom: '1.5rem' }}>
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
                background: '#fff',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.75rem',
                  flexWrap: 'wrap',
                  marginBottom: collapsedSections.periodComparison ? 0 : '0.85rem',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    aria-expanded={!collapsedSections.periodComparison}
                    onClick={() => toggleSection('periodComparison')}
                    style={{ padding: '0.25rem 0.6rem', cursor: 'pointer' }}
                  >
                    {collapsedSections.periodComparison ? '▸ Développer' : '▾ Réduire'}
                  </button>
                  <h2 style={{ margin: 0 }}>Comparaison période contre période / année contre année</h2>
                </div>

                {!collapsedSections.periodComparison && availableKeys.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.9rem' }}>
                      <span>Échelle :</span>
                      <select
                        value={compareMode}
                        onChange={(e) => {
                          const nextMode = e.target.value === 'year' ? 'year' : 'month';
                          setCompareMode(nextMode);
                          setPeriodA('');
                          setPeriodB('');
                        }}
                        style={{ padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                      >
                        <option value="month">Période (mois)</option>
                        <option value="year">Année contre année</option>
                      </select>
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.9rem' }}>
                      <span>Référence (A) :</span>
                      <select
                        value={effectiveA}
                        onChange={(e) => setPeriodA(e.target.value)}
                        style={{ padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                      >
                        {availableKeys.map((k) => (
                          <option key={k} value={k}>
                            {formatKeyLabel(k)}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.9rem' }}>
                      <span>Comparée (B) :</span>
                      <select
                        value={effectiveB}
                        onChange={(e) => setPeriodB(e.target.value)}
                        style={{ padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                      >
                        {availableKeys.map((k) => (
                          <option key={k} value={k}>
                            {formatKeyLabel(k)}
                          </option>
                        ))}
                      </select>
                    </label>

                    <button
                      type="button"
                      onClick={() => {
                        setPeriodA(effectiveB);
                        setPeriodB(effectiveA);
                      }}
                      style={{ padding: '0.3rem 0.6rem', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc', cursor: 'pointer' }}
                    >
                      ⇄ Inverser
                    </button>
                  </div>
                )}
              </div>

              {!collapsedSections.periodComparison && (
                availableKeys.length === 0 ? (
                  <p style={{ margin: 0, color: '#64748b' }}>
                    Aucune date exploitable trouvée sur les transactions pour effectuer une comparaison.
                  </p>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                      <thead>
                        <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}>
                          <th style={{ padding: '0.5rem' }}>Catégorie</th>
                          <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            {formatKeyLabel(effectiveA)}
                          </th>
                          <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            {formatKeyLabel(effectiveB)}
                          </th>
                          <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            Écart ($)
                          </th>
                          <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            Écart (%)
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => {
                          const diffColor = r.diff > 0 ? '#b91c1c' : r.diff < 0 ? '#15803d' : '#475569';
                          return (
                            <tr key={r.category} style={{ borderBottom: '1px solid #e2e8f0' }}>
                              <td style={{ padding: '0.5rem', fontWeight: 500 }}>{r.category}</td>
                              <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                {formatCad(r.valA)}
                              </td>
                              <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                {formatCad(r.valB)}
                              </td>
                              <td
                                style={{
                                  padding: '0.5rem',
                                  textAlign: 'right',
                                  fontWeight: 600,
                                  color: diffColor,
                                  fontVariantNumeric: 'tabular-nums',
                                }}
                              >
                                {formatCad(r.diff, true)}
                              </td>
                              <td
                                style={{
                                  padding: '0.5rem',
                                  textAlign: 'right',
                                  fontWeight: 600,
                                  color: diffColor,
                                  fontVariantNumeric: 'tabular-nums',
                                }}
                              >
                                {r.pct === null ? '—' : `${r.pct > 0 ? '+' : ''}${r.pct.toFixed(1)} %`}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr style={{ borderTop: '2px solid #94a3b8', fontWeight: 700, background: '#f8fafc' }}>
                          <td style={{ padding: '0.55rem' }}>Total des dépenses</td>
                          <td style={{ padding: '0.55rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            {formatCad(totalA)}
                          </td>
                          <td style={{ padding: '0.55rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                            {formatCad(totalB)}
                          </td>
                          <td
                            style={{
                              padding: '0.55rem',
                              textAlign: 'right',
                              color: totalDiff > 0 ? '#b91c1c' : totalDiff < 0 ? '#15803d' : '#0f172a',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {formatCad(totalDiff, true)}
                          </td>
                          <td
                            style={{
                              padding: '0.55rem',
                              textAlign: 'right',
                              color: totalDiff > 0 ? '#b91c1c' : totalDiff < 0 ? '#15803d' : '#0f172a',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {totalPct === null ? '—' : `${totalPct > 0 ? '+' : ''}${totalPct.toFixed(1)} %`}
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )
              )}
            </div>
          </section>
        );
      })()}

      {transactions.length > 0 && (() => {
        const expenseTx = activeTransactions
          .filter((tx) => tx.amount < 0 && tx.date)
          .map((tx) => ({
            ...tx,
            absAmount: Math.abs(tx.amount),
            timestamp: Date.parse(tx.date),
            normKey: (tx.description || tx.category || 'transaction')
              .toLowerCase()
              .replace(/[0-9]+/g, '')
              .replace(/[^a-zà-ÿ]+/gi, ' ')
              .trim()
              .slice(0, 32),
          }))
          .filter((tx) => !Number.isNaN(tx.timestamp) && tx.normKey.length > 0)
          .sort((a, b) => a.timestamp - b.timestamp);

        const groups = new Map<string, typeof expenseTx>();
        for (const tx of expenseTx) {
          const list = groups.get(tx.normKey) ?? [];
          list.push(tx);
          groups.set(tx.normKey, list);
        }

        const recurringItems: Array<{
          key: string;
          label: string;
          category: string;
          avgAmount: number;
          avgDays: number;
          count: number;
          lastDate: string;
        }> = [];

        groups.forEach((items, key) => {
          if (items.length < 2) return;
          const intervals: number[] = [];
          for (let i = 1; i < items.length; i++) {
            const diffDays = (items[i].timestamp - items[i - 1].timestamp) / 86400000;
            if (diffDays >= 15 && diffDays <= 45) {
              intervals.push(diffDays);
            }
          }
          if (intervals.length === 0) return;

          const avgAmount = items.reduce((s, x) => s + x.absAmount, 0) / items.length;
          const amountConsistent = items.every(
            (x) => avgAmount > 0 && Math.abs(x.absAmount - avgAmount) / avgAmount <= 0.25
          );
          if (!amountConsistent) return;

          const avgDays = Math.round(intervals.reduce((s, d) => s + d, 0) / intervals.length);
          const last = items[items.length - 1];
          recurringItems.push({
            key,
            label: last.description || key,
            category: last.category || 'Non catégorisé',
            avgAmount,
            avgDays,
            count: items.length,
            lastDate: last.date,
          });
        });

        recurringItems.sort((a, b) => b.avgAmount - a.avgAmount);

        const byCategory = new Map<string, number[]>();
        for (const tx of expenseTx) {
          const cat = tx.category || 'Non catégorisé';
          const arr = byCategory.get(cat) ?? [];
          arr.push(tx.absAmount);
          byCategory.set(cat, arr);
        }

        const anomalies = expenseTx
          .filter((tx) => {
            const cat = tx.category || 'Non catégorisé';
            const vals = byCategory.get(cat) ?? [];
            if (vals.length < 3) return false;
            const avg = vals.reduce((s, v) => s + v, 0) / vals.length;
            return avg > 0 && tx.absAmount >= avg * 1.8 && tx.absAmount - avg >= 25;
          })
          .map((tx) => {
            const cat = tx.category || 'Non catégorisé';
            const vals = byCategory.get(cat) ?? [];
            const avg = vals.reduce((s, v) => s + v, 0) / vals.length;
            return {
              id: tx.id ?? `${tx.date}-${tx.description}-${tx.absAmount}`,
              date: tx.date,
              description: tx.description || cat,
              category: cat,
              amount: tx.absAmount,
              avg,
              ratio: tx.absAmount / avg,
            };
          })
          .sort((a, b) => b.amount - a.amount)
          .slice(0, 8);

        return (
          <section style={{ marginBottom: '1.5rem' }}>
            <div
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
                background: '#fff',
              }}
            >
              <h2 style={{ margin: '0 0 0.85rem' }}>Dépenses récurrentes et anomalies</h2>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem' }}>
                <div>
                  <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.98rem', color: '#0f172a' }}>
                    Dépenses récurrentes ({recurringItems.length})
                  </h3>
                  {recurringItems.length === 0 ? (
                    <p style={{ margin: 0, fontSize: '0.88rem', color: '#64748b' }}>
                      Aucune récurrence périodique détectée sur les transactions chargées.
                    </p>
                  ) : (
                    <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                      {recurringItems.map((item) => (
                        <li
                          key={item.key}
                          style={{
                            border: '1px solid #e2e8f0',
                            borderRadius: '8px',
                            padding: '0.55rem 0.7rem',
                            background: '#f8fafc',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '0.5rem',
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{item.label}</div>
                            <div style={{ fontSize: '0.78rem', color: '#475569' }}>
                              {item.category} · ~{item.avgDays} j ({item.count}x · dern. {item.lastDate})
                            </div>
                          </div>
                          <strong style={{ fontVariantNumeric: 'tabular-nums', fontSize: '0.92rem' }}>
                            {formatCad(item.avgAmount)}
                          </strong>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div>
                  <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.98rem', color: '#0f172a' }}>
                    Anomalies de montant ({anomalies.length})
                  </h3>
                  {anomalies.length === 0 ? (
                    <p style={{ margin: 0, fontSize: '0.88rem', color: '#64748b' }}>
                      Aucun écart atypique détecté au-dessus des moyennes de catégorie.
                    </p>
                  ) : (
                    <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                      {anomalies.map((a) => (
                        <li
                          key={a.id}
                          style={{
                            border: '1px solid #fecaca',
                            borderLeft: '4px solid #dc2626',
                            borderRadius: '8px',
                            padding: '0.55rem 0.7rem',
                            background: '#fef2f2',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '0.5rem',
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{a.description}</div>
                            <div style={{ fontSize: '0.78rem', color: '#7f1d1d' }}>
                              {a.date} · {a.category} · {a.ratio.toFixed(1)}x la moyenne ({formatCad(a.avg)})
                            </div>
                          </div>
                          <strong style={{ color: '#b91c1c', fontVariantNumeric: 'tabular-nums', fontSize: '0.92rem' }}>
                            {formatCad(a.amount)}
                          </strong>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          </section>
        );
      })()}

      {transactions.length > 0 && (
          <>
            <button
              type="button"
              onClick={handleExportCsv}
              style={{ padding: '0.4rem 0.8rem', cursor: 'pointer' }}
            >
              Exporter en CSV ({visibleTransactions.length})
            </button>
            <button
              type="button"
              onClick={handleClearAll}
              style={{ padding: '0.4rem 0.8rem', cursor: 'pointer' }}
            >
              Effacer les transactions locales
            </button>
          </>
        )}
      </div>

      <div
        style={{
          display: 'flex',
          gap: '2rem',
          margin: '1rem 0 2rem',
          fontWeight: 'bold',
          fontSize: '1.05rem',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ color: '#b91c1c' }}>Dépenses : {formatCad(totalExpenses)}</span>
        <span style={{ color: '#15803d' }}>
          Dépôts / Paiements : {formatCad(totalDeposits)}
        </span>
        <span>Solde net : {formatCad(totalDeposits - totalExpenses, true)}</span>
      </div>

      <section style={{ marginBottom: '1.5rem' }}>

        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '1rem', background: '#fff' }}>
          <button type="button" aria-expanded={!collapsedSections.summary} onClick={() => toggleSection('summary')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.summary ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0 }}>Résumé du budget et répartition par catégorie</h2>
          
        </div>
        {!collapsedSections.summary && (
        
<table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}>
              <th style={{ padding: '0.5rem' }}>Catégorie</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Dépensé</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>% des dépenses</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Budget mensuel ($)</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Écart</th>
              <th style={{ padding: '0.5rem', width: 180 }}>Progression budget</th>
            </tr>
          </thead>
          <tbody>
            {summaryByCategory.map((row) => {
              const isOver = row.monthlyLimit > 0 && row.remaining < 0;
              return (
                <tr key={row.category} style={{ borderBottom: '1px solid #e2e8f0' }}>
                  <td style={{ padding: '0.5rem', fontWeight: 500 }}>{row.category}</td>
                  <td style={{ padding: '0.5rem', textAlign: 'right', whiteSpace: 'nowrap' , fontVariantNumeric: 'tabular-nums'}}>
                    {formatCad(row.spent)} <span style={{ fontSize: '0.82rem', color: '#64748b', fontWeight: 400 }}>(moy. {formatCad(row.monthlyAvg)}/mois)</span>
                  </td>
                  <td
                    style={{
                      padding: '0.5rem',
                      textAlign: 'right',
                      color: '#4b5563',
                      whiteSpace: 'nowrap',
                     fontVariantNumeric: 'tabular-nums'}}
                  >
                    {row.shareOfExpenses.toFixed(1)} %
                  </td>
                  <td style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>
                    <input
                      type="number"
                      min={0}
                      step={10}
                      value={budgetDrafts[row.category] !== undefined ? budgetDrafts[row.category] : String(row.monthlyLimit)}
                      onFocus={(e) => {
                        if (row.monthlyLimit === 0) {
                          setBudgetDrafts((prev) => ({ ...prev, [row.category]: '' }));
                          e.currentTarget.select();
                        }
                      }}
                      onChange={(e) => handleBudgetChange(row.category, e.target.value)}
                      onBlur={() => {
                        const raw = budgetDrafts[row.category];
                        if (raw !== undefined) {
                          const num = Number(raw);
                          const clean = raw.trim() === '' || Number.isNaN(num) ? 0 : Math.max(0, num);
                          setBudgetDrafts((prev) => {
                            const copy = { ...prev };
                            delete copy[row.category];
                            return copy;
                          });
                          void handleBudgetChange(row.category, String(clean));
                        }
                      }}
                      style={{ width: 90, textAlign: 'right', padding: '0.2rem 0.4rem' , fontVariantNumeric: 'tabular-nums'}}
                    />
                  </td>
                  <td
                    style={{
                      padding: '0.5rem',
                      textAlign: 'right',
                      color: isOver ? '#b91c1c' : '#15803d',
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                     fontVariantNumeric: 'tabular-nums'}}
                  >
                    {row.monthlyLimit > 0
                      ? `${formatCad(row.remaining, true)}`
                      : '—'}
                  </td>
                  <td style={{ padding: '0.5rem' }}>
                    {row.monthlyLimit > 0 ? (
                      <div
                        style={{
                          background: '#e5e7eb',
                          height: 10,
                          borderRadius: 5,
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${row.budgetRatio}%`,
                            height: '100%',
                            background: isOver ? '#dc2626' : '#2563eb',
                          }}
                        />
                      </div>
                    ) : (
                      <span style={{ fontSize: '0.8rem', color: '#6b7280' }}>Sans limite</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        )}
      </section>

      {transactions.length > 0 && (
        <section
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))',
            gap: '2rem',
            marginBottom: '1.5rem',
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "0.65rem", flexWrap: "wrap", marginBottom: "0.75rem", paddingBottom: "0.4rem", borderBottom: "1px solid #e2e8f0", border: '1px solid #e2e8f0', borderRadius: '10px', padding: '1rem', background: '#fff' }}><button type="button" aria-expanded={!collapsedSections.merchants} onClick={() => toggleSection('merchants')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.merchants ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0, fontSize: "1.15rem" }}>Top des marchands / descriptions</h2></div>
            {!collapsedSections.merchants && (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}>
                  <th style={{ padding: '0.5rem' }}>Description</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Nb</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Total</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Part</th>
                </tr>
              </thead>
              <tbody>
                {topMerchants.map((m) => (
                  <tr key={m.description} style={{ borderBottom: '1px solid #e2e8f0' }}>
                    <td style={{ padding: '0.5rem' }}>
                      <button
                        type="button"
                        onClick={() => setSearchQuery(m.description)}
                        title="Filtrer par cette description"
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          color: '#1d4ed8',
                          textDecoration: 'underline',
                          cursor: 'pointer',
                          textAlign: 'left',
                          fontSize: 'inherit',
                         fontVariantNumeric: 'tabular-nums'}}
                      >
                        {m.description}
                      </button>
                    </td>
                    <td style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>{m.count}</td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                       fontVariantNumeric: 'tabular-nums'}}
                    >
                      {formatCad(m.totalSpent)}
                    </td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        color: '#4b5563',
                        whiteSpace: 'nowrap',
                       fontVariantNumeric: 'tabular-nums'}}
                    >
                      {m.shareOfExpenses.toFixed(1)} %
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            )}
          </div>

          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "0.65rem", flexWrap: "wrap", marginBottom: "0.75rem", paddingBottom: "0.4rem", borderBottom: "1px solid #e2e8f0", border: '1px solid #e2e8f0', borderRadius: '10px', padding: '1rem', background: '#fff' }}><button type="button" aria-expanded={!collapsedSections.statements} onClick={() => toggleSection('statements')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.statements ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0, fontSize: "1.15rem" }}>Résumé par relevé / période</h2></div>
            {!collapsedSections.statements && (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}>
                  <th style={{ padding: '0.5rem' }}>Relevé / Période</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Op.</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Dépenses</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Dépôts</th>
                </tr>
              </thead>
              <tbody>
                {summaryByPeriod.map((p) => (
                  <tr key={p.period} style={{ borderBottom: '1px solid #e2e8f0' }}>
                    <td
                      style={{
                        padding: '0.5rem',
                        fontWeight: 500,
                        maxWidth: 220,
                        wordBreak: 'break-word',
                      }}
                    >
                      {p.period}
                    </td>
                    <td style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>{p.count}</td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        color: '#b91c1c',
                        whiteSpace: 'nowrap',
                       fontVariantNumeric: 'tabular-nums'}}
                    >
                      {formatCad(p.expenses)}
                    </td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        color: '#15803d',
                        whiteSpace: 'nowrap',
                       fontVariantNumeric: 'tabular-nums'}}
                    >
                      {formatCad(p.deposits)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            )}
          </div>
        </section>
      )}

      {transactions.length > 0 && (
        
      <>
<section style={{ marginBottom: '1.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '1rem', background: '#fff' }}>
          <button
            type="button"
            aria-expanded={!collapsedSections.evolution}
            onClick={() => toggleSection('evolution')}
            style={{ padding: '0.25rem 0.6rem', cursor: 'pointer' }}
          >
            {collapsedSections.evolution ? '▸ Développer' : '▾ Réduire'}
          </button>
          <h2 style={{ margin: 0 }}>Suivi et évolution par catégorie</h2>
        </div>

        {!collapsedSections.evolution && (
          <div style={{ overflowX: 'auto', background: '#fff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '0.75rem' }}>
            {categoryEvolution.months.length === 0 ? (
              <p style={{ margin: 0, color: '#64748b' }}>Aucune donnée mensuelle disponible pour le moment.</p>
            ) : (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '1rem' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.95rem' }}>
                    <span>Catégorie du graphique :</span>
                    <select
                      value={selectedEvolutionCat}
                      onChange={(e) => setSelectedEvolutionCat(e.target.value)}
                      style={{ padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
                    >
                      <option value="ALL">Total mensuel (toutes catégories)</option>
                      {categoryEvolution.rows.map((r) => (
                        <option key={r.category} value={r.category}>
                          {r.category}
                        </option>
                      ))}
                    </select>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.95rem' }}>
            <span>Affichage :</span>
            <select
              value={chartMode}
              onChange={(e) => setChartMode(e.target.value as 'bars' | 'line')}
              style={{ padding: '0.3rem 0.5rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}
            >
              <option value="bars">Barres</option>
              <option value="line">Courbe / tendance</option>
            </select>
          </label>
        </div>

                {(() => {
                  const targetRow =
                    selectedEvolutionCat === 'ALL'
                      ? null
                      : categoryEvolution.rows.find((r) => r.category === selectedEvolutionCat) ?? null;

                  const seriesValues = categoryEvolution.months.map((_, idx) => {
                    if (targetRow) return targetRow.values[idx] ?? 0;
                    return categoryEvolution.rows.reduce((sum, r) => sum + (r.values[idx] ?? 0), 0);
                  });

                  const budgetLimit = targetRow && targetRow.monthlyLimit > 0 ? targetRow.monthlyLimit : 0;
          const maxVal = Math.max(1, budgetLimit, ...seriesValues);
                  const chartWidth = Math.max(420, categoryEvolution.months.length * 76);
                  const chartHeight = 170;
                  const padTop = 18;
                  const padBottom = 28;
                  const plotHeight = chartHeight - padTop - padBottom;
                  const barGap = 14;
                  const barWidth = Math.max(
                    18,
                    Math.min(54, (chartWidth - barGap * (seriesValues.length + 1)) / Math.max(1, seriesValues.length))
                  );

                  return (
                    <div style={{ marginBottom: '1.25rem', overflowX: 'auto' }}>
                    {seriesValues.length > 1 && (() => {
                      const n = seriesValues.length;
                      const meanX = (n - 1) / 2;
                      const meanY = seriesValues.reduce((a, b) => a + b, 0) / n;
                      let num = 0;
                      let den = 0;
                      for (let i = 0; i < n; i++) {
                        num += (i - meanX) * (seriesValues[i] - meanY);
                        den += (i - meanX) * (i - meanX);
                      }
                      const slope = den === 0 ? 0 : num / den;
                      const sign = slope > 0 ? '+' : slope < 0 ? '-' : '';
                      const formattedSlope = `${sign}${formatCad(Math.abs(slope))} / mois`;
                      const slopeColor = slope > 0 ? '#dc2626' : slope < 0 ? '#16a34a' : '#475569';
                      const arrow = slope > 0 ? '↗ ' : slope < 0 ? '↘ ' : '';

                      return (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '0.5rem',
                            marginBottom: '0.5rem',
                            fontSize: '0.9rem',
                            color: '#334155',
                          }}
                        >
                          <span>Tendance :</span>
                          <strong style={{ color: slopeColor, fontVariantNumeric: 'tabular-nums' }}>
                            {arrow}{formattedSlope}
                          </strong>
                        </div>
                      );
                    })()}
                      <svg
                        width={chartWidth}
                        height={chartHeight}
                        viewBox={`0 0 ${chartWidth} ${chartHeight}`}
                        role="img"
                        aria-label="Graphique d'évolution mensuelle"
                        style={{ display: 'block', maxWidth: '100%' }}
                      >
                        <line
                          x1={0}
                          y1={padTop + plotHeight}
                          x2={chartWidth}
                          y2={padTop + plotHeight}
                          stroke="#cbd5e1"
                          strokeWidth={1}
                        />
                        {seriesValues.map((val, idx) => {
                          const barH = Math.round((val / maxVal) * plotHeight);
                          const x = barGap + idx * ((chartWidth - barGap) / Math.max(1, seriesValues.length));
                          const y = padTop + (plotHeight - barH);
                          const overBudget = Boolean(targetRow && targetRow.monthlyLimit > 0 && val > targetRow.monthlyLimit);
                          const fill = overBudget ? '#dc2626' : targetRow ? '#2563eb' : '#0f766e';
                          const label = formatMonthLabel(categoryEvolution.months[idx]);

                          return (
                            <g key={categoryEvolution.months[idx]}>
                              {chartMode === 'bars' ? (
                            <rect
                              x={x}
                              y={y}
                              width={barWidth}
                              height={Math.max(val > 0 ? 3 : 0, barH)}
                              rx={4}
                              fill={fill}
                            >
                              <title>{`${label} : ${formatCad(val)}`}</title>
                            </rect>
                          ) : (
                            <circle cx={x + barWidth / 2} cy={y} r={4.5} fill={fill}>
                              <title>{`${label} : ${formatCad(val)}`}</title>
                            </circle>
                          )}
                              {val > 0 && (
                                <text
                                  x={x + barWidth / 2}
                                  y={Math.max(12, y - 4)}
                                  textAnchor="middle"
                                  fontSize="10"
                                  fill="#334155"
                                >
                                  {Math.round(val)} $
                                </text>
                              )}
                              <text
                                x={x + barWidth / 2}
                                y={chartHeight - 8}
                                textAnchor="middle"
                                fontSize="11"
                                fill="#475569"
                              >
                                {label}
                              </text>
                            </g>
                          );
                        })}
                    {chartMode === 'line' && seriesValues.length > 1 && (() => {
                      const points = seriesValues
                        .map((val, idx) => {
                          const x = barGap + idx * ((chartWidth - barGap) / Math.max(1, seriesValues.length)) + barWidth / 2;
                          const barH = Math.round((val / maxVal) * plotHeight);
                          const y = padTop + (plotHeight - barH);
                          return `${x},${y}`;
                        })
                        .join(' ');

                      const n = seriesValues.length;
                      const meanX = (n - 1) / 2;
                      const meanY = seriesValues.reduce((a, b) => a + b, 0) / n;
                      let num = 0;
                      let den = 0;
                      for (let i = 0; i < n; i++) {
                        num += (i - meanX) * (seriesValues[i] - meanY);
                        den += (i - meanX) * (i - meanX);
                      }
                      const slope = den === 0 ? 0 : num / den;
                      const intercept = meanY - slope * meanX;
                      const y0 = intercept;
                      const y1 = intercept + slope * (n - 1);

                      const xStart = barGap + barWidth / 2;
                      const xEnd = barGap + (n - 1) * ((chartWidth - barGap) / Math.max(1, n)) + barWidth / 2;
                      const yStart = padTop + (plotHeight - Math.round((y0 / maxVal) * plotHeight));
                      const yEnd = padTop + (plotHeight - Math.round((y1 / maxVal) * plotHeight));

                      return (
                        <>
                          <polyline
                            fill="none"
                            stroke={targetRow ? '#2563eb' : '#0f766e'}
                            strokeWidth={2.5}
                            points={points}
                          />
                          <line
                            x1={xStart}
                            y1={yStart}
                            x2={xEnd}
                            y2={yEnd}
                            stroke="#64748b"
                            strokeWidth={1.5}
                            strokeDasharray="4 4"
                          />
                        </>
                      );
                    })()}
                  </svg>
                    </div>
                  );
                })()}

                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}>
                      <th style={{ padding: '0.5rem' }}>Catégorie</th>
                      {categoryEvolution.months.map((m) => (
                        <th key={m} style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          {formatMonthLabel(m)}
                        </th>
                      ))}
                      <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>Total</th>
                      <th style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>Évolution</th>
                    </tr>
                  </thead>
                  <tbody>
                    {categoryEvolution.rows.map((r) => {
                      const deltaLabel =
                        r.deltaPct === null
                          ? '—'
                          : `${r.deltaPct > 0 ? '↗ +' : r.deltaPct < 0 ? '↘ ' : ''}${r.deltaPct.toFixed(1)} %`;
                      const deltaColor =
                        r.deltaPct === null
                          ? '#64748b'
                          : r.deltaPct > 0
                          ? '#dc2626'
                          : r.deltaPct < 0
                          ? '#16a34a'
                          : '#334155';

                      return (
                        <tr key={r.category} style={{ borderBottom: '1px solid #e2e8f0' }}>
                          <td style={{ padding: '0.5rem', fontWeight: 500 }}>{r.category}</td>
                          {r.values.map((val, idx) => {
                            const overBudget = r.monthlyLimit > 0 && val > r.monthlyLimit;
                            return (
                              <td
                                key={categoryEvolution.months[idx]}
                                style={{
                                  padding: '0.5rem',
                                  textAlign: 'right',
                                  fontVariantNumeric: 'tabular-nums',
                                  color: overBudget ? '#dc2626' : val === 0 ? '#94a3b8' : '#0f172a',
                                  fontWeight: overBudget ? 600 : 400,
                                }}
                              >
                                {val > 0 ? formatCad(val) : '0,00 $'}
                              </td>
                            );
                          })}
                          <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                            {formatCad(r.total)}
                          </td>
                          <td style={{ padding: '0.5rem', textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: deltaColor }}>
                            {deltaLabel}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </>
            )}
          </div>
        )}
      </section>

<section style={{ marginBottom: '1.5rem' }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '0.75rem',
              marginBottom: '0.75rem',
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "0.65rem", flexWrap: "wrap", marginBottom: "0.75rem", paddingBottom: "0.4rem", borderBottom: "1px solid #e2e8f0", border: '1px solid #e2e8f0', borderRadius: '10px', padding: '1rem', background: '#fff' }}><button type="button" aria-expanded={!collapsedSections.transactions} onClick={() => toggleSection('transactions')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.transactions ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0, fontSize: "1.15rem" }}>Transactions ({visibleTransactions.length})</h2></div>


            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Rechercher une description ou date..."
                style={{ padding: '0.3rem 0.5rem' }}
              />

              {searchQuery && (<button type="button" onClick={() => setSearchQuery('')} style={{ padding: '0.3rem 0.5rem', cursor: 'pointer' }}>Effacer</button>)}
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as 'all' | 'expenses' | 'deposits')}
              >
                <option value="all">Tous les montants</option>
                <option value="expenses">Dépenses seulement</option>
                <option value="deposits">Dépôts / Paiements seulement</option>
              </select>

              <select
                value={periodFilter}
                onChange={(e) => setPeriodFilter(e.target.value)}
              >
                <option value="Toutes">Toutes périodes / relevés</option>
                {availablePeriods.map((period) => (
                  <option key={period} value={period}>
                    {period}
                  </option>
                ))}
              </select>

              <select
                value={selectedCategoryFilter}
                onChange={(e) => setSelectedCategoryFilter(e.target.value)}
              >
                <option value="Toutes">Toutes catégories</option>
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>

              <select
                value={sortBy}
                onChange={(e) =>
                  setSortBy(e.target.value as 'order' | 'amount-desc' | 'amount-asc' | 'date')
                }
              >
                <option value="order">Ordre d’importation</option>
                <option value="amount-desc">Montant décroissant</option>
                <option value="amount-asc">Montant croissant</option>
                <option value="date">Date</option>
              </select>

              {(searchQuery ||
                typeFilter !== 'all' ||
                periodFilter !== 'Toutes' ||
                selectedCategoryFilter !== 'Toutes' ||
                sortBy !== 'order') && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setTypeFilter('all');
                    setPeriodFilter('Toutes');
                    setSelectedCategoryFilter('Toutes');
                    setSortBy('order');
                  }}
                  style={{ padding: '0.3rem 0.6rem', cursor: 'pointer' }}
                >
                  Réinitialiser filtres
                </button>
              )}
            </div>
          </div>
            {!collapsedSections.transactions && (<>

          {(() => {
const groups = Array.from(visibleTransactions.reduce((acc, tx) => {
const k = /^\d{4}-\d{2}/.test(tx.date) ? tx.date.slice(0, 7) : 'Sans date';
const arr = acc.get(k) ?? [];
arr.push(tx);
acc.set(k, arr);
return acc;
}, new Map<string, typeof visibleTransactions>()));
const isPaiementCreditTx = (tx: { category?: string }) => {
  const c = (tx.category || '').trim().toLowerCase();
  return c === 'paiement crédit' || c === 'paiement credit';
};
const keys = groups.map(([k]) => k);
const totalCred = visibleTransactions.filter((tx) => !isPaiementCreditTx(tx)).reduce((sum, tx) => (tx.amount > 0 ? sum + tx.amount : sum), 0);
const totalDeb = visibleTransactions.filter((tx) => !isPaiementCreditTx(tx)).reduce((sum, tx) => (tx.amount < 0 ? sum + tx.amount : sum), 0);
const totalNet = visibleTransactions.filter((tx) => !isPaiementCreditTx(tx)).reduce((sum, tx) => sum + tx.amount, 0);
return (
<div>
<div style={{ display: 'flex', gap: '1.25rem', padding: '0.5rem 0.75rem', background: '#eef2ff', borderRadius: '4px', marginBottom: '0.65rem', flexWrap: 'wrap', fontWeight: 600 }}>
<span>Transactions : {visibleTransactions.length}</span>
<span style={{ marginLeft: 'auto', color: '#15803d', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>Crédits : {formatCad(totalCred, true)}</span>
<span style={{ color: '#b91c1c', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>Débits : {formatCad(totalDeb)}</span>
<span style={{ color: totalNet < 0 ? '#b91c1c' : '#15803d', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>Solde net : {formatCad(totalNet, true)}</span>
</div>
<div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}>
<button type="button" onClick={() => setCollapsedMonths(Object.fromEntries(keys.map((k) => [k, true])))} style={{ padding: '0.25rem 0.6rem', cursor: 'pointer' }}>Tout réduire (mois)</button>
<button type="button" onClick={() => setCollapsedMonths({})} style={{ padding: '0.25rem 0.6rem', cursor: 'pointer' }}>Tout développer (mois)</button>
</div>
{groups.map(([monthKey, monthTxs]) => {
const isCol = !!collapsedMonths[monthKey];
const tot = monthTxs.filter((tx) => !isPaiementCreditTx(tx)).reduce((sum, tx) => sum + tx.amount, 0);
const cred = monthTxs.filter((tx) => !isPaiementCreditTx(tx)).reduce((sum, tx) => (tx.amount > 0 ? sum + tx.amount : sum), 0);
const deb = monthTxs.filter((tx) => !isPaiementCreditTx(tx)).reduce((sum, tx) => (tx.amount < 0 ? sum + tx.amount : sum), 0);
return (
<div key={monthKey} style={{ marginBottom: '1.25rem' }}>
<div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.45rem 0.65rem', background: '#f5f5f5', borderRadius: '4px', marginBottom: isCol ? 0 : '0.4rem' }}>
<button type="button" aria-expanded={!isCol} onClick={() => toggleMonth(monthKey)} style={{ padding: '0.2rem 0.55rem', cursor: 'pointer' }}>{isCol ? '▸ Développer' : '▾ Réduire'}</button>
<strong>{formatMonthLabel(monthKey)}</strong>
<span>({monthTxs.length})</span>
<span style={{ marginLeft: 'auto', color: '#15803d', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>Crédits : {formatCad(cred, true)}</span>
<span style={{ color: '#b91c1c', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>Débits : {formatCad(deb)}</span>
<span style={{ fontWeight: 700, color: tot < 0 ? '#b91c1c' : '#15803d', fontVariantNumeric: 'tabular-nums' }}>Net : {formatCad(tot, true)}</span>
</div>
{!isCol && (
<table style={{ width: '100%', borderCollapse: 'collapse' }}>
<thead><tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left' }}><th style={{ padding: '0.5rem' }}>Date</th><th style={{ padding: '0.5rem' }}>Description</th><th style={{ padding: '0.5rem', textAlign: 'right' , fontVariantNumeric: 'tabular-nums'}}>Montant</th><th style={{ padding: '0.5rem' }}>Catégorie</th></tr></thead>
<tbody>
{monthTxs.map((tx) => (
<tr key={tx.id} style={{ borderBottom: '1px solid #e2e8f0' }}>
<td style={{ padding: '0.5rem', whiteSpace: 'nowrap' }}>{formatTxDate(tx)}</td>
<td style={{ padding: '0.5rem' }}>{tx.description}</td>
<td style={{ padding: '0.5rem', textAlign: 'right', color: tx.amount < 0 ? '#b91c1c' : '#15803d', fontWeight: 600, whiteSpace: 'nowrap' , fontVariantNumeric: 'tabular-nums'}}>{formatCad(tx.amount, true)}</td>
<td style={{ padding: '0.5rem' }}><select value={tx.category} onChange={(e) => handleCategoryChange(tx.id, e.target.value)}>{CATEGORIES.map((cat) => (<option key={cat} value={cat}>{cat}</option>))}</select></td>
</tr>
))}
</tbody>
</table>
)}
</div>
);
})}
</div>
);
})()}
            </>)}
        </section>
      </>
      )}
    </main>
  );
}