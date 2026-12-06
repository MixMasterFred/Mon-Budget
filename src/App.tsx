import { useEffect, useMemo, useState } from 'react';
import { extractLinesFromPdf } from './utils/pdfReader';
import { parseRbcTransactions, type Transaction } from './utils/rbcParser';
import { detectStatementType } from './utils/detectStatementType';
import { parseCibcCreditCard } from './utils/cibcCreditCard';
import {
  clearSavedTransactions,
  deleteTransactionsByBatchId,
  loadBudgets,
  loadCategoryRules,
  loadSavedTransactions,
  OFFICIAL_CATEGORIES,
  saveBudgetLimit,
  saveCategoryRule,
  updateTransactionCategoryInDb,
  type CategoryBudget,
} from './utils/db';

const CATEGORIES = [...OFFICIAL_CATEGORIES];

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


function formatMonthLabel(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const d = new Date(Number(match[1]), Number(match[2]) - 1, 1);
  return d.toLocaleDateString("fr-CA", { month: "long", year: "numeric" });
}

export default function App() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const toggleMonth = (m: string) => setCollapsedMonths((prev) => ({ ...prev, [m]: !prev[m] }));
  const toggleSection = (key: string) => setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  const [recurringScope, setRecurringScope] = useState<'all' | 'Crédit' | 'Débit'>('all');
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

  async function handleBudgetChange(category: string, valueStr: string) {
    const numeric = Number(valueStr);
    const safeLimit = Number.isNaN(numeric) ? 0 : Math.max(0, numeric);
    setBudgets((prev) =>
      prev.map((b) => (b.category === category ? { ...b, monthlyLimit: safeLimit } : b))
    );
    await saveBudgetLimit(category, safeLimit);
  }

  const [recurringMonth, setRecurringMonth] = useState<string>('2026-08');
  const recurringCreditItems = [
    { id: 'rec-credit-caa', label: 'CAA', source: 'Crédit' as const, amount: 29.32, dayOfMonth: 2, category: 'Abonnements' },
    { id: 'rec-credit-zoleo', label: 'Zoleo', source: 'Crédit' as const, amount: 26.25, dayOfMonth: 10, category: 'Abonnements' },
    { id: 'rec-credit-spotify', label: 'Spotify', source: 'Crédit' as const, amount: 24.13, dayOfMonth: 10, category: 'Abonnements' },
    { id: 'rec-credit-fizz', label: 'FIZZ (récurrent)', source: 'Crédit' as const, amount: 79.48, dayOfMonth: 14, category: 'Abonnements' },
    { id: 'rec-credit-cancer', label: 'Cancer', source: 'Crédit' as const, amount: 42.3, dayOfMonth: 17, category: 'Abonnements' },
    { id: 'rec-credit-netflix', label: 'Netflix', source: 'Crédit' as const, amount: 27.58, dayOfMonth: 28, category: 'Abonnements' },
  ];
  const recurringDebitItems = [
    { id: 'rec-debit-gendron', label: 'Gendron (Maison)', source: 'Débit' as const, amount: 128.69, dayOfMonth: 1, category: 'Assurances' },
    { id: 'rec-debit-intact', label: 'Intact (Auto)', source: 'Débit' as const, amount: 90, dayOfMonth: 3, category: 'Assurances' },
    { id: 'rec-debit-cogeco', label: 'Cogeco', source: 'Débit' as const, amount: 70, dayOfMonth: 8, category: 'Logement' },
    { id: 'rec-debit-affirm', label: 'Affirm', source: 'Débit' as const, amount: 64.63, dayOfMonth: 12, category: 'Autres' },
    { id: 'rec-debit-hydro', label: 'Hydro', source: 'Débit' as const, amount: 250, dayOfMonth: 25, category: 'Logement' },
    { id: 'rec-debit-humania', label: 'Humania', source: 'Débit' as const, amount: 17.01, dayOfMonth: 28, category: 'Assurances' },
    { id: 'rec-debit-youtube', label: 'PayPal Youtube', source: 'Débit' as const, amount: 14.94, dayOfMonth: 29, category: 'Abonnements' },
    { id: 'rec-debit-hypotheque', label: 'Hypothèque', source: 'Débit' as const, amount: 555.15, dayOfMonth: 30, category: 'Logement' },
    { id: 'rec-debit-marge', label: 'Marge', source: 'Débit' as const, amount: 153.13, dayOfMonth: 30, category: 'Logement' },
  ];
  const RECURRING_MONTHLY_EXPENSES = [...recurringCreditItems, ...recurringDebitItems];
  const totalRecurringCredit = recurringCreditItems.reduce((s, i) => s + i.amount, 0);
  const totalRecurringDebit = recurringDebitItems.reduce((s, i) => s + i.amount, 0);
  const totalRecurringAll = totalRecurringCredit + totalRecurringDebit;
  async function handleImportRecurringExpenses(monthPrefix = recurringMonth, scope: 'all' | 'Crédit' | 'Débit' = recurringScope) {
    if (!/^\d{4}-\d{2}$/.test(monthPrefix)) { setStatus('Format de mois invalide (attendu : AAAA-MM).'); return; }
    const existing = new Set(transactions.map((t) => t.date + '|' + t.description + '|' + t.amount));
    const [y, m] = monthPrefix.split('-').map(Number);
    const maxDay = new Date(y, m, 0).getDate();
    const pool = scope === 'all' ? RECURRING_MONTHLY_EXPENSES : RECURRING_MONTHLY_EXPENSES.filter((i) => i.source === scope);
    const toAdd = pool.map((item) => { const d = String(Math.min(item.dayOfMonth, maxDay)).padStart(2, '0'); return { id: item.id + '-' + monthPrefix, date: monthPrefix + '-' + d, description: '[' + item.source + '] ' + item.label, amount: -Math.abs(item.amount), category: (OFFICIAL_CATEGORIES as readonly string[]).includes(item.category) ? item.category : 'À vérifier', merchantKey: item.id }; }).filter((tx) => !existing.has(tx.date + '|' + tx.description + '|' + tx.amount));
    if (!toAdd.length) { setStatus('Aucune nouvelle dépense récurrente (' + (scope === 'all' ? 'Tous' : scope) + ') à importer pour ' + monthPrefix + '.'); return; }
    setTransactions((prev) => [...toAdd, ...prev]);
    setStatus(toAdd.length + ' dépense(s) récurrente(s) (' + (scope === 'all' ? 'Tous' : scope) + ') importée(s) pour ' + monthPrefix + '.');
  }
  async function handleRemoveRecurringExpenses(monthPrefix = recurringMonth, scope: 'all' | 'Crédit' | 'Débit' = recurringScope) {
    if (!/^\d{4}-\d{2}$/.test(monthPrefix)) { setStatus('Format de mois invalide (attendu : AAAA-MM).'); return; }
    const ok = (tx: Transaction) => typeof tx.id === 'string' && tx.id.endsWith('-' + monthPrefix) && (scope === 'all' ? (tx.id.startsWith('rec-credit-') || tx.id.startsWith('rec-debit-')) : scope === 'Crédit' ? tx.id.startsWith('rec-credit-') : tx.id.startsWith('rec-debit-'));
    const count = transactions.filter(ok).length;
    if (!count) { setStatus('Aucune dépense récurrente (' + (scope === 'all' ? 'Tous' : scope) + ') à retirer pour ' + monthPrefix + '.'); return; }
    setTransactions((prev) => prev.filter((tx) => !ok(tx)));
    setStatus(count + ' dépense(s) récurrente(s) (' + (scope === 'all' ? 'Tous' : scope) + ') retirée(s) pour ' + monthPrefix + '.');
  }
  const lastImportBatch = useMemo(() => {
    for (let i = transactions.length - 1; i >= 0; i--) {
      const tx = transactions[i];
      if (tx.sourceBatchId) {
        return {
          batchId: tx.sourceBatchId,
          fileName: tx.sourceFileName ?? 'dernier relevé',
        };
      }
    }
    return null;
  }, [transactions]);

  async function handleUndoLastImport() {
    if (!lastImportBatch) return;

    const removedCount = await deleteTransactionsByBatchId(lastImportBatch.batchId);
    const remaining = transactions.filter(
      (t) => t.sourceBatchId !== lastImportBatch.batchId
    );

    setTransactions(remaining);
    const remainingPeriods = new Set(remaining.map((t) => extractPeriodLabel(t)));
    if (periodFilter !== 'Toutes' && !remainingPeriods.has(periodFilter)) {
      setPeriodFilter('Toutes');
    }
    setStatus(
      `Dernier import (${lastImportBatch.fileName}) effacé : ${removedCount} transaction(s) retirée(s).`
    );
  }

  async function handleClearAll() {
    await clearSavedTransactions();
    setTransactions([]);
    setPeriodFilter('Toutes');
    setSearchQuery('');
    setStatus('Toutes les transactions locales ont été effacées (vos règles apprises sont conservées).');
  }

  const totalExpenses = useMemo(
    () =>
      transactions
        .filter((t) => t.amount < 0)
        .reduce((sum, t) => sum + Math.abs(t.amount), 0),
    [transactions]
  );

  const totalDeposits = useMemo(
    () =>
      transactions
        .filter((t) => t.amount > 0)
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

    return uniqueCategories.map((category) => {
      const budgetObj = budgets.find((b) => b.category === category);
      const monthlyLimit = budgetObj ? budgetObj.monthlyLimit : 0;
      const spent = spentMap.get(category) ?? 0;
      const remaining = monthlyLimit - spent;
      const budgetRatio = monthlyLimit > 0 ? Math.min(100, (spent / monthlyLimit) * 100) : 0;
      const shareOfExpenses = totalExpenses > 0 ? (spent / totalExpenses) * 100 : 0;

      return {
        category,
        spent,
        monthlyLimit,
        remaining,
        budgetRatio,
        shareOfExpenses,
      };
    });
  }, [transactions, budgets, totalExpenses]);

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
      <h1>Budget PDF Local</h1>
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
        {transactions.length > 0 && (
          <>
            <button
              type="button"
              onClick={handleExportCsv}
              style={{ padding: '0.4rem 0.8rem', cursor: 'pointer' }}
            >
              Exporter en CSV ({visibleTransactions.length})
            </button>
            {lastImportBatch && (
              <button
                type="button"
                onClick={handleUndoLastImport}
                style={{ padding: '0.4rem 0.8rem', cursor: 'pointer' }}
              >
                Effacer le dernier import ({lastImportBatch.fileName})
              </button>
            )}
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
        <span style={{ color: '#b91c1c' }}>Dépenses : {totalExpenses.toFixed(2)} $</span>
        <span style={{ color: '#15803d' }}>
          Dépôts / Paiements : {totalDeposits.toFixed(2)} $
        </span>
        <span>Solde net : {(totalDeposits - totalExpenses).toFixed(2)} $</span>
      </div>

<section style={{ marginBottom: '2.5rem' }}><div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}><button type="button" aria-expanded={!collapsedSections.recurring} onClick={() => toggleSection('recurring')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.recurring ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0 }}>Dépenses récurrentes mensuelles (Crédit / Débit)</h2><label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}><span>Mois :</span><input type="month" value={recurringMonth} onChange={(e) => setRecurringMonth(e.target.value)} style={{ padding: '0.3rem 0.5rem' }} /></label><button type="button" onClick={() => handleImportRecurringExpenses(recurringMonth, recurringScope)} style={{ padding: '0.35rem 0.75rem', cursor: 'pointer' }}>Importer les récurrences du mois</button><label style={{display:"flex",alignItems:"center",gap:"0.4rem"}}><span>Type :</span><select value={recurringScope} onChange={(e)=>setRecurringScope(e.target.value as "all" | "Crédit" | "Débit")} style={{padding:"0.3rem 0.5rem"}}><option value="all">Tous (Crédit + Débit)</option><option value="Crédit">Crédit seulement</option><option value="Débit">Débit seulement</option></select></label><button type="button" onClick={() => handleRemoveRecurringExpenses(recurringMonth, recurringScope)} style={{ padding: "0.35rem 0.75rem", cursor: "pointer" }}>Retirer les récurrences du mois</button></div><div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '1.5rem' }}><div><h3 style={{ marginTop: 0 }}>Crédit — {totalRecurringCredit.toFixed(2)} $</h3><table style={{ width: '100%', borderCollapse: 'collapse' }}><thead><tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}><th style={{ padding: '0.45rem' }}>Jour</th><th style={{ padding: '0.45rem' }}>Dépense</th><th style={{ padding: '0.45rem' }}>Catégorie</th><th style={{ padding: '0.45rem', textAlign: 'right' }}>Montant</th></tr></thead><tbody>{recurringCreditItems.map((item) => (<tr key={item.id} style={{ borderBottom: '1px solid #eee' }}><td style={{ padding: '0.45rem' }}>{String(item.dayOfMonth).padStart(2, '0')}</td><td style={{ padding: '0.45rem' }}>{item.label}</td><td style={{ padding: '0.45rem' }}>{item.category}</td><td style={{ padding: '0.45rem', textAlign: 'right', whiteSpace: 'nowrap' }}>{item.amount.toFixed(2)} $</td></tr>))}</tbody><tfoot><tr style={{ borderTop: '2px solid #ccc', fontWeight: 'bold' }}><td colSpan={3} style={{ padding: '0.45rem' }}>Sous-total Crédit</td><td style={{ padding: '0.45rem', textAlign: 'right', whiteSpace: 'nowrap' }}>{totalRecurringCredit.toFixed(2)} $</td></tr></tfoot></table></div><div><h3 style={{ marginTop: 0 }}>Débit — {totalRecurringDebit.toFixed(2)} $</h3><table style={{ width: '100%', borderCollapse: 'collapse' }}><thead><tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}><th style={{ padding: '0.45rem' }}>Jour</th><th style={{ padding: '0.45rem' }}>Dépense</th><th style={{ padding: '0.45rem' }}>Catégorie</th><th style={{ padding: '0.45rem', textAlign: 'right' }}>Montant</th></tr></thead><tbody>{recurringDebitItems.map((item) => (<tr key={item.id} style={{ borderBottom: '1px solid #eee' }}><td style={{ padding: '0.45rem' }}>{String(item.dayOfMonth).padStart(2, '0')}</td><td style={{ padding: '0.45rem' }}>{item.label}</td><td style={{ padding: '0.45rem' }}>{item.category}</td><td style={{ padding: '0.45rem', textAlign: 'right', whiteSpace: 'nowrap' }}>{item.amount.toFixed(2)} $</td></tr>))}</tbody><tfoot><tr style={{ borderTop: '2px solid #ccc', fontWeight: 'bold' }}><td colSpan={3} style={{ padding: '0.45rem' }}>Sous-total Débit</td><td style={{ padding: '0.45rem', textAlign: 'right', whiteSpace: 'nowrap' }}>{totalRecurringDebit.toFixed(2)} $</td></tr></tfoot></table></div></div><p style={{ fontWeight: 'bold', marginTop: '0.75rem' }}>Total récurrent mensuel combiné (Crédit + Débit) : {totalRecurringAll.toFixed(2)} $</p></section>
      <section style={{ marginBottom: '2.5rem' }}>

        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
          <button type="button" aria-expanded={!collapsedSections.summary} onClick={() => toggleSection('summary')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.summary ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0 }}>Résumé du budget et répartition par catégorie</h2>
          
        </div>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}>
              <th style={{ padding: '0.5rem' }}>Catégorie</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>Dépensé</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>% des dépenses</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>Budget mensuel ($)</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>Écart</th>
              <th style={{ padding: '0.5rem', width: 180 }}>Progression budget</th>
            </tr>
          </thead>
          <tbody>
            {summaryByCategory.map((row) => {
              const isOver = row.monthlyLimit > 0 && row.spent > row.monthlyLimit;
              return (
                <tr key={row.category} style={{ borderBottom: '1px solid #eee' }}>
                  <td style={{ padding: '0.5rem', fontWeight: 500 }}>{row.category}</td>
                  <td style={{ padding: '0.5rem', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {row.spent.toFixed(2)} $
                  </td>
                  <td
                    style={{
                      padding: '0.5rem',
                      textAlign: 'right',
                      color: '#4b5563',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {row.shareOfExpenses.toFixed(1)} %
                  </td>
                  <td style={{ padding: '0.5rem', textAlign: 'right' }}>
                    <input
                      type="number"
                      min={0}
                      step={10}
                      value={row.monthlyLimit}
                      onChange={(e) => handleBudgetChange(row.category, e.target.value)}
                      style={{ width: 90, textAlign: 'right', padding: '0.2rem 0.4rem' }}
                    />
                  </td>
                  <td
                    style={{
                      padding: '0.5rem',
                      textAlign: 'right',
                      color: isOver ? '#b91c1c' : '#15803d',
                      fontWeight: 600,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {row.monthlyLimit > 0
                      ? `${row.remaining >= 0 ? '+' : ''}${row.remaining.toFixed(2)} $`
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
      </section>

      {transactions.length > 0 && (
        <section
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))',
            gap: '2rem',
            marginBottom: '2.5rem',
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem" }}><button type="button" aria-expanded={!collapsedSections.merchants} onClick={() => toggleSection('merchants')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.merchants ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0 }}>Top des marchands / descriptions</h2></div>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}>
                  <th style={{ padding: '0.5rem' }}>Description</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Nb</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Total</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Part</th>
                </tr>
              </thead>
              <tbody>
                {topMerchants.map((m) => (
                  <tr key={m.description} style={{ borderBottom: '1px solid #eee' }}>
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
                        }}
                      >
                        {m.description}
                      </button>
                    </td>
                    <td style={{ padding: '0.5rem', textAlign: 'right' }}>{m.count}</td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {m.totalSpent.toFixed(2)} $
                    </td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        color: '#4b5563',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {m.shareOfExpenses.toFixed(1)} %
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem" }}><button type="button" aria-expanded={!collapsedSections.statements} onClick={() => toggleSection('statements')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.statements ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0 }}>Résumé par relevé / période</h2></div>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}>
                  <th style={{ padding: '0.5rem' }}>Relevé / Période</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Op.</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Dépenses</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Dépôts</th>
                </tr>
              </thead>
              <tbody>
                {summaryByPeriod.map((p) => (
                  <tr key={p.period} style={{ borderBottom: '1px solid #eee' }}>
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
                    <td style={{ padding: '0.5rem', textAlign: 'right' }}>{p.count}</td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        color: '#b91c1c',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {p.expenses.toFixed(2)} $
                    </td>
                    <td
                      style={{
                        padding: '0.5rem',
                        textAlign: 'right',
                        color: '#15803d',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {p.deposits.toFixed(2)} $
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {transactions.length > 0 && (
        <section>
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
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}><button type="button" aria-expanded={!collapsedSections.transactions} onClick={() => toggleSection('transactions')} style={{ padding: "0.25rem 0.6rem", cursor: "pointer" }}>{collapsedSections.transactions ? "▸ Développer" : "▾ Réduire"}</button><h2 style={{ margin: 0 }}>Transactions ({visibleTransactions.length})</h2></div>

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

          {(() => {
const groups = Array.from(visibleTransactions.reduce((acc, tx) => {
const k = /^\d{4}-\d{2}/.test(tx.date) ? tx.date.slice(0, 7) : 'Sans date';
const arr = acc.get(k) ?? [];
arr.push(tx);
acc.set(k, arr);
return acc;
}, new Map<string, typeof visibleTransactions>()));
const keys = groups.map(([k]) => k);
const totalCred = visibleTransactions.reduce((sum, t) => t.amount > 0 ? sum + t.amount : sum, 0);
const totalDeb = visibleTransactions.reduce((sum, t) => t.amount < 0 ? sum + t.amount : sum, 0);
const totalNet = visibleTransactions.reduce((sum, t) => sum + t.amount, 0);
return (
<div>
<div style={{ display: 'flex', gap: '1.25rem', padding: '0.5rem 0.75rem', background: '#eef2ff', borderRadius: '4px', marginBottom: '0.65rem', flexWrap: 'wrap', fontWeight: 600 }}>
<span>Transactions : {visibleTransactions.length}</span>
<span style={{ color: '#15803d' }}>Crédits : +{totalCred.toFixed(2)} $</span>
<span style={{ color: '#b91c1c' }}>Débits : {totalDeb.toFixed(2)} $</span>
<span style={{ marginLeft: 'auto', color: totalNet < 0 ? '#b91c1c' : '#15803d' }}>Solde net : {totalNet.toFixed(2)} $</span>
</div>
<div style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.75rem', flexWrap: 'wrap' }}>
<button type="button" onClick={() => setCollapsedMonths(Object.fromEntries(keys.map((k) => [k, true])))} style={{ padding: '0.25rem 0.6rem', cursor: 'pointer' }}>Tout réduire (mois)</button>
<button type="button" onClick={() => setCollapsedMonths({})} style={{ padding: '0.25rem 0.6rem', cursor: 'pointer' }}>Tout développer (mois)</button>
</div>
{groups.map(([monthKey, monthTxs]) => {
const isCol = !!collapsedMonths[monthKey];
const tot = monthTxs.reduce((sum, t) => sum + t.amount, 0);
const cred = monthTxs.reduce((sum, t) => t.amount > 0 ? sum + t.amount : sum, 0);
const deb = monthTxs.reduce((sum, t) => t.amount < 0 ? sum + t.amount : sum, 0);
return (
<div key={monthKey} style={{ marginBottom: '1.25rem' }}>
<div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', padding: '0.45rem 0.65rem', background: '#f5f5f5', borderRadius: '4px', marginBottom: isCol ? 0 : '0.4rem' }}>
<button type="button" aria-expanded={!isCol} onClick={() => toggleMonth(monthKey)} style={{ padding: '0.2rem 0.55rem', cursor: 'pointer' }}>{isCol ? '▸ Développer' : '▾ Réduire'}</button>
<strong>{formatMonthLabel(monthKey)}</strong>
<span>({monthTxs.length})</span>
<span style={{ marginLeft: 'auto', color: '#15803d', fontWeight: 500 }}>Crédits : +{cred.toFixed(2)} $</span>
<span style={{ color: '#b91c1c', fontWeight: 500 }}>Débits : {deb.toFixed(2)} $</span>
<span style={{ fontWeight: 600, color: tot < 0 ? '#b91c1c' : '#15803d' }}>Net : {tot.toFixed(2)} $</span>
</div>
{!isCol && (
<table style={{ width: '100%', borderCollapse: 'collapse' }}>
<thead><tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}><th style={{ padding: '0.5rem' }}>Date</th><th style={{ padding: '0.5rem' }}>Description</th><th style={{ padding: '0.5rem', textAlign: 'right' }}>Montant</th><th style={{ padding: '0.5rem' }}>Catégorie</th></tr></thead>
<tbody>
{monthTxs.map((tx) => (
<tr key={tx.id} style={{ borderBottom: '1px solid #eee' }}>
<td style={{ padding: '0.5rem', whiteSpace: 'nowrap' }}>{formatTxDate(tx)}</td>
<td style={{ padding: '0.5rem' }}>{tx.description}</td>
<td style={{ padding: '0.5rem', textAlign: 'right', color: tx.amount < 0 ? '#b91c1c' : '#15803d', fontWeight: 600, whiteSpace: 'nowrap' }}>{tx.amount.toFixed(2)} $</td>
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
        </section>
      )}
    </main>
  );
}