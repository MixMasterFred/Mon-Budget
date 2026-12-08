import { Fragment, useEffect, useMemo, useState, useRef } from 'react';
import { extractLinesFromPdf } from './utils/pdfReader';
import { parseRbcTransactions, type Transaction } from './utils/rbcParser';
import { parseCsvTransactions } from './utils/csvParser';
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
const MONTHS_FR = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

function formatCad(n: number, signed = false): string {
  const abs = Math.abs(n).toLocaleString('fr-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (Object.is(Math.sign(n), -1)) return '-' + abs + ' $';
  if (signed && Math.sign(n) === 1) return '+' + abs + ' $';
  return abs + ' $';
}

function formatTxDate(tx: Transaction): string {
  const raw = (tx.date ?? '').trim();
  if (!raw) return '—';
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const idx = Number.parseInt(m[2], 10) - 1;
    if (idx >= 0 && idx < 12) return `${Number.parseInt(m[3], 10)} ${MONTHS_FR[idx]} ${m[1]}`;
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
    return raw.length > 32 ? `${raw.slice(0, 29).trim()}…` : raw;
  }
  if (tx.id.toLowerCase().startsWith('cibc-')) return 'Carte CIBC';
  if (tx.id.toLowerCase().startsWith('csv-')) return tx.sourceFileName || 'Import CSV';
  return 'Relevé RBC';
}

export default function App() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const hasLoadedInitialTxRef = useRef(false);
  const csvInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const [budgets, setBudgets] = useState<CategoryBudget[]>([]);
  const [categoryRules, setCategoryRules] = useState<Record<string, string>>({});
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState('Toutes');
  const [typeFilter, setTypeFilter] = useState<'all' | 'expenses' | 'deposits'>('all');
  const [periodFilter, setPeriodFilter] = useState('Toutes');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'order' | 'amount-desc' | 'amount-asc' | 'date'>('order');
  const [status, setStatus] = useState('Chargement des données locales...');
  const [backupStatusMessage, setBackupStatusMessage] = useState('');
const [lastImportedBatch, setLastImportedBatch] = useState<{
  batchId: string;
  fileName: string;
  count: number;
} | null>(null);
  const toggleAllSections = (collapse: boolean) =>
    setCollapsedSections(collapse ? { summary: true, transactions: true } : { summary: false, transactions: false });

  const toggleSection = (key: string) =>
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const toggleMonth = (monthKey: string) =>
    setCollapsedMonths((prev) => ({ ...prev, [monthKey]: !prev[monthKey] }));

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
            : 'Choisissez un ou plusieurs relevés PDF RBC, carte CIBC ou fichiers CSV (100 % local).'
        );
      } catch (err) {
        console.error(err);
        hasLoadedInitialTxRef.current = true;
        setStatus('Erreur lors de l’ouverture du stockage local IndexedDB.');
      }
    }
    void init();
  }, []);

  useEffect(() => {
    if (!hasLoadedInitialTxRef.current) return;
    void saveTransactions(transactions);
  }, [transactions]);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length === 0) return;
    setStatus(`Analyse de ${files.length} relevé(s) PDF et application de vos règles en cours...`);
    try {
      const existingIds = new Set(transactions.map((t) => t.id));
      const added: Transaction[] = [];
      let autoCategorizedCount = 0;
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const batchId = `batch-${Date.now()}-${i}`;
        const extracted = await extractLinesFromPdf(file);
        const statementType = detectStatementType(extracted.map((l) => l.text).join('\n'));
        const parsed = statementType === 'cibc-credit' ? parseCibcCreditCard(extracted) : parseRbcTransactions(extracted, batchId, file.name);
        for (const tx of parsed) {
          if (!existingIds.has(tx.id)) {
            existingIds.add(tx.id);
            const key = normalizeMerchantKey(tx.description);
            const learned = categoryRules[key];
            if (learned && learned !== tx.category) autoCategorizedCount += 1;
            added.push({ ...tx, category: learned ?? tx.category, sourceBatchId: batchId, sourceFileName: file.name });
          }
        }
      }
      const updated = [...transactions, ...added];
      setTransactions(updated);
if (added.length > 0) {
  const lastTx = added[added.length - 1];
  const batchId = lastTx.sourceBatchId ?? '';
  const fileName = lastTx.sourceFileName ?? 'dernier relevé PDF';
  const countInBatch = added.filter((t) => t.sourceBatchId === batchId).length;
  setLastImportedBatch({ batchId, fileName, count: countInBatch });
}
      setStatus(`${added.length} nouvelle(s) transaction(s) PDF ajoutée(s), dont ${autoCategorizedCount} classée(s) automatiquement (${updated.length} au total).`);
    } catch (err) {
      console.error(err);
      setStatus('Erreur lors de la lecture des PDF.');
    } finally {
      event.target.value = '';
    }
  }

  async function handleCsvFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length === 0) return;
    setStatus(`Importation de ${files.length} fichier(s) CSV et application de vos règles...`);
    try {
      const existingIds = new Set(transactions.map((t) => t.id));
      const added: Transaction[] = [];
      let autoCategorizedCount = 0;
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const batchId = `csv-${Date.now()}-${i}`;
        const text = await file.text();
        const parsed = parseCsvTransactions(text, batchId, file.name);
        for (const tx of parsed) {
          if (!existingIds.has(tx.id)) {
            existingIds.add(tx.id);
            const key = normalizeMerchantKey(tx.description);
            const learned = categoryRules[key];
            if (learned && learned !== tx.category) autoCategorizedCount += 1;
            added.push({ ...tx, category: learned ?? tx.category, sourceBatchId: batchId, sourceFileName: file.name });
          }
        }
      }
      const updated = [...transactions, ...added];
      setTransactions(updated);
if (added.length > 0) {
  const lastTx = added[added.length - 1];
  const batchId = lastTx.sourceBatchId ?? '';
  const fileName = lastTx.sourceFileName ?? 'dernier fichier CSV';
  const countInBatch = added.filter((t) => t.sourceBatchId === batchId).length;
  setLastImportedBatch({ batchId, fileName, count: countInBatch });
}
      setStatus(`${added.length} nouvelle(s) transaction(s) CSV ajoutée(s), dont ${autoCategorizedCount} classée(s) automatiquement (${updated.length} au total).`);
    } catch (err) {
      console.error(err);
      setStatus('Erreur lors de la lecture des CSV.');
    } finally {
      event.target.value = '';
    }
  }async function handleCategoryChange(id: string, newCategory: string) {
    const targetTx = transactions.find((tx) => tx.id === id);
    if (!targetTx) return;
    const merchantKey = normalizeMerchantKey(targetTx.description);
    if (merchantKey) {
      const updated = { ...categoryRules, [merchantKey]: newCategory };
      setCategoryRules(updated);
      await saveCategoryRule(merchantKey, newCategory);
    }
    const matchingIds: string[] = [];
    setTransactions((prev) =>
      prev.map((tx) => {
        if (tx.id === id || (merchantKey && normalizeMerchantKey(tx.description) === merchantKey)) {
          matchingIds.push(tx.id);
          return { ...tx, category: newCategory };
        }
        return tx;
      })
    );
    await Promise.all(matchingIds.map((txId) => updateTransactionCategoryInDb(txId, newCategory)));
  }

  async function handleBudgetChange(category: string, valueStr: string) {
    const num = Number(valueStr);
    const safeLimit = valueStr.trim() === '' || Number.isNaN(num) ? 0 : Math.max(0, num);
    setBudgets((prev) => {
      const exists = prev.some((b) => b.category === category);
      if (exists) return prev.map((b) => (b.category === category ? { ...b, monthlyLimit: safeLimit } : b));
      return [...prev, { category, monthlyLimit: safeLimit }];
    });
    await saveBudgetLimit(category, safeLimit);
  }
async function handleUndoLastImport() {
  if (!lastImportedBatch) return;
  const remaining = transactions.filter((tx) => {
    if (lastImportedBatch.batchId && tx.sourceBatchId) {
      return tx.sourceBatchId !== lastImportedBatch.batchId;
    }
    return tx.sourceFileName !== lastImportedBatch.fileName;
  });
  const removedCount = transactions.length - remaining.length;
  setTransactions(remaining);
  await saveTransactions(remaining);
  setStatus(
    `${removedCount} transaction(s) du fichier « ${lastImportedBatch.fileName} » retirée(s) (${remaining.length} au total).`
  );
  setLastImportedBatch(null);
}
  async function handleClearAll() {
    await clearSavedTransactions();
    setTransactions([]);
    setPeriodFilter('Toutes');
    setSearchQuery('');
    setBackupStatusMessage('');setLastImportedBatch(null);
    setStatus('Toutes les transactions locales ont été effacées (vos règles apprises sont conservées).');
  }

  function handleExportJson() {
    const payload = {
      exportedAt: new Date().toISOString(),
      transactions,
      budgets,
      categoryRules,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `budget-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setBackupStatusMessage('Sauvegarde JSON exportée.');
  }

  async function handleImportJson(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (Array.isArray(data.transactions)) {
        setTransactions(data.transactions);
        await saveTransactions(data.transactions);
      }
      if (Array.isArray(data.budgets)) {
        setBudgets(data.budgets);
        for (const b of data.budgets) {
          if (b?.category) await saveBudgetLimit(b.category, Number(b.monthlyLimit) || 0);
        }
      }
      if (data.categoryRules && typeof data.categoryRules === 'object') {
        setCategoryRules(data.categoryRules);
        for (const [k, v] of Object.entries(data.categoryRules)) {
          if (typeof v === 'string') await saveCategoryRule(k, v);
        }
      }
      setBackupStatusMessage('Sauvegarde JSON restaurée avec succès.');
    } catch (err) {
      console.error(err);
      setBackupStatusMessage('Fichier JSON invalide.');
    } finally {
      event.target.value = '';
    }
  }

  const isCreditCat = (cat?: string) =>
    (cat || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') === 'paiement credit';

  const totalExpenses = useMemo(
    () => transactions.filter((t) => t.amount < 0 && !isCreditCat(t.category)).reduce((s, t) => s + Math.abs(t.amount), 0),
    [transactions]
  );

  const totalDeposits = useMemo(
    () => transactions.filter((t) => t.amount > 0 && !isCreditCat(t.category)).reduce((s, t) => s + t.amount, 0),
    [transactions]
  );

  const totalBudgets = useMemo(
    () => budgets.filter((b) => b.category !== 'Dépôts / Revenus').reduce((s, b) => s + b.monthlyLimit, 0),
    [budgets]
  );

  const summaryByCategory = useMemo(() => {
    const spentMap = new Map<string, number>();
    for (const tx of transactions) {
      if (tx.amount < 0) spentMap.set(tx.category, (spentMap.get(tx.category) ?? 0) + Math.abs(tx.amount));
    }
    const known = new Set(budgets.map((b) => b.category));
    const cats = Array.from(
      new Set([
        ...budgets.filter((b) => b.category !== 'Dépôts / Revenus').map((b) => b.category),
        ...CATEGORIES.filter((c) => c !== 'Dépôts / Revenus' && !known.has(c)),
        ...Array.from(spentMap.keys()).filter((c) => c !== 'Dépôts / Revenus'),
      ])
    );
    return cats.map((category) => {
      const monthlyLimit = budgets.find((b) => b.category === category)?.monthlyLimit ?? 0;
      const spent = spentMap.get(category) ?? 0;
      return {
        category,
        spent,
        monthlyLimit,
        remaining: monthlyLimit - spent,
        shareOfExpenses: totalExpenses > 0 ? (spent / totalExpenses) * 100 : 0,
      };
    });
  }, [transactions, budgets, totalExpenses]);

  const availablePeriods = useMemo(() => {
    const set = new Set<string>();
    for (const tx of transactions) set.add(extractPeriodLabel(tx));
    return Array.from(set);
  }, [transactions]);

  const visibleTransactions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = transactions.filter((t) => {
      if (selectedCategoryFilter !== 'Toutes' && t.category !== selectedCategoryFilter) return false;
      if (typeFilter === 'expenses' && t.amount >= 0) return false;
      if (typeFilter === 'deposits' && t.amount <= 0) return false;
      if (periodFilter !== 'Toutes' && extractPeriodLabel(t) !== periodFilter) return false;
      if (q && !t.description.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sortBy === 'amount-desc') return [...filtered].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    if (sortBy === 'amount-asc') return [...filtered].sort((a, b) => Math.abs(a.amount) - Math.abs(b.amount));
    if (sortBy === 'date') return [...filtered].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '', 'fr'));
    return filtered;
  }, [transactions, selectedCategoryFilter, typeFilter, periodFilter, searchQuery, sortBy]);

  const groupedTransactionsByMonth = useMemo(() => {
    const groups = new Map<string, { key: string; label: string; items: Transaction[] }>();
    for (const tx of visibleTransactions) {
      const match = (tx.date ?? '').trim().match(/^(\d{4})-(\d{2})/);
      const key = match ? `${match[1]}-${match[2]}` : 'sans-date';
      let label = 'Date non précisée';
      if (match) {
        const idx = Number.parseInt(match[2], 10) - 1;
        label = idx >= 0 && idx < 12 ? `${MONTHS_FR[idx]} ${match[1]}` : `${match[2]}/${match[1]}`;
      }
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(tx);
      } else {
        groups.set(key, { key, label, items: [tx] });
      }
    }
    return Array.from(groups.values());
  }, [visibleTransactions]);

  function handleExportCsv() {
    const rows = visibleTransactions.length > 0 ? visibleTransactions : transactions;
    if (rows.length === 0) return;
    const esc = (v: string | number) => `"${String(v).split('"').join('""')}"`;
    const header = ['Période / Relevé', 'Date', 'Description', 'Montant ($)', 'Catégorie'].map(esc).join(';');
    const lines = rows.map((tx) =>
      [extractPeriodLabel(tx), tx.date ?? formatTxDate(tx), tx.description, tx.amount.toFixed(2).replace('.', ','), tx.category]
        .map(esc)
        .join(';')
    );
    const blob = new Blob(['\uFEFF' + [header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `budget-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    setBackupStatusMessage('Export CSV généré.');
  }return (
    <main style={{ maxWidth: 1120, margin: '2rem auto', padding: '0 1rem', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
        <h1 style={{ margin: 0 }}>Budget PDF Local</h1>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button type="button" onClick={() => toggleAllSections(true)} style={{ padding: '0.3rem 0.65rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff' }}>
            Tout réduire
          </button>
          <button type="button" onClick={() => toggleAllSections(false)} style={{ padding: '0.3rem 0.65rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff' }}>
            Tout développer
          </button>
        </div>
      </div>

      <p style={{ color: '#334155', marginTop: 0 }}>{status}</p>

      <section style={{ marginBottom: '1.5rem' }}>
        <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', padding: '1rem', background: '#fff' }}>
          <h2 style={{ margin: '0 0 0.75rem', fontSize: '1.1rem' }}>Importation PDF / CSV et export</h2>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center' }}>
            <input type="file" accept="application/pdf" multiple onChange={handleFileChange} />
            <input ref={csvInputRef} type="file" accept=".csv,text/csv" multiple onChange={handleCsvFileChange} style={{ display: 'none' }} />
            <input ref={jsonInputRef} type="file" accept=".json,application/json" onChange={handleImportJson} style={{ display: 'none' }} />

            <button
              type="button"
              onClick={() => csvInputRef.current?.click()}
              style={{ padding: '0.4rem 0.75rem', borderRadius: '6px', border: '1px solid #0f766e', background: '#f0fdfa', color: '#0f766e', fontWeight: 600, cursor: 'pointer' }}
            >
              Importer CSV
            </button>

            <button type="button" onClick={handleExportCsv} style={{ padding: '0.4rem 0.75rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc' }}>
              Exporter en CSV ({visibleTransactions.length})
            </button>

            <button type="button" onClick={handleExportJson} style={{ padding: '0.4rem 0.75rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc' }}>
              Exporter JSON
            </button>

            <button type="button" onClick={() => jsonInputRef.current?.click()} style={{ padding: '0.4rem 0.75rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#f8fafc' }}>
              Importer JSON
            </button>

            <button type="button" onClick={handleClearAll} style={{ padding: '0.4rem 0.75rem', cursor: 'pointer', borderRadius: '6px', border: '1px solid #fecaca', background: '#fef2f2', color: '#991b1b' }}>
{lastImportedBatch && (
  <button
    type="button"
    onClick={() => void handleUndoLastImport()}
    style={{
      padding: '0.4rem 0.75rem',
      cursor: 'pointer',
      borderRadius: '6px',
      border: '1px solid #f59e0b',
      background: '#fffbeb',
      color: '#92400e',
      fontWeight: 600,
    }}
  >
    Effacer dernier fichier ({lastImportedBatch.fileName})
  </button>
)}
              Effacer les transactions locales
            </button>
          </div>

          {backupStatusMessage && (
            <p style={{ margin: '0.6rem 0 0', fontSize: '0.88rem', color: '#0f766e', fontWeight: 500 }}>{backupStatusMessage}</p>
          )}
        </div>
      </section>

      <section style={{ marginBottom: '1.5rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem' }}>
        <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.85rem', background: '#fff' }}>
          <div style={{ fontSize: '0.8rem', color: '#64748b' }}>Total dépenses</div>
          <div style={{ fontSize: '1.2rem', fontWeight: 700, color: '#b91c1c', marginTop: '0.2rem' }}>{formatCad(-totalExpenses, true)}</div>
        </div>
        <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.85rem', background: '#fff' }}>
          <div style={{ fontSize: '0.8rem', color: '#64748b' }}>Total dépôts</div>
          <div style={{ fontSize: '1.2rem', fontWeight: 700, color: '#15803d', marginTop: '0.2rem' }}>{formatCad(totalDeposits, true)}</div>
        </div>
        <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.85rem', background: '#fff' }}>
          <div style={{ fontSize: '0.8rem', color: '#64748b' }}>Budgets mensuels</div>
          <div style={{ fontSize: '1.2rem', fontWeight: 700, color: '#0f172a', marginTop: '0.2rem' }}>{formatCad(totalBudgets, false)}</div>
        </div>
        <div style={{ border: '1px solid #e2e8f0', borderRadius: '8px', padding: '0.85rem', background: '#fff' }}>
          <div style={{ fontSize: '0.8rem', color: '#64748b' }}>Transactions</div>
          <div style={{ fontSize: '1.2rem', fontWeight: 700, color: '#0f172a', marginTop: '0.2rem' }}>{transactions.length}</div>
        </div>
      </section><section style={{ marginBottom: '1.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Résumé par catégorie</h2>
          <button type="button" onClick={() => toggleSection('summary')} style={{ cursor: 'pointer', padding: '0.3rem 0.65rem', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff' }}>
            {collapsedSections.summary ? 'Afficher' : 'Réduire'}
          </button>
        </div>

        {!collapsedSections.summary && (
          <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '8px', background: '#fff' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left', background: '#f8fafc' }}>
                  <th style={{ padding: '0.6rem' }}>Catégorie</th>
                  <th style={{ padding: '0.6rem' }}>Dépensé</th>
                  <th style={{ padding: '0.6rem' }}>Limite mensuelle ($)</th>
                  <th style={{ padding: '0.6rem' }}>Solde</th>
                  <th style={{ padding: '0.6rem' }}>% dépenses</th>
                </tr>
              </thead>
              <tbody>
                {summaryByCategory.map((row) => (
                  <tr key={row.category} style={{ borderBottom: '1px solid #e2e8f0' }}>
                    <td style={{ padding: '0.55rem 0.6rem', fontWeight: 500 }}>{row.category}</td>
                    <td style={{ padding: '0.55rem 0.6rem', color: '#b91c1c' }}>{formatCad(-row.spent, true)}</td>
                    <td style={{ padding: '0.55rem 0.6rem' }}>
                      <input
                        type="number"
                        min={0}
                        step="10"
                        value={row.monthlyLimit || ''}
                        onChange={(e) => void handleBudgetChange(row.category, e.target.value)}
                        style={{ width: 95, padding: '0.25rem 0.45rem', borderRadius: '4px', border: '1px solid #cbd5e1' }}
                      />
                    </td>
                    <td style={{ padding: '0.55rem 0.6rem', color: row.monthlyLimit > 0 && row.remaining < 0 ? '#b91c1c' : '#334155' }}>
                      {row.monthlyLimit > 0 ? formatCad(row.remaining, true) : '—'}
                    </td>
                    <td style={{ padding: '0.55rem 0.6rem' }}>{row.shareOfExpenses.toFixed(1)} %</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.1rem' }}>Transactions ({visibleTransactions.length})</h2>
          <button type="button" onClick={() => toggleSection('transactions')} style={{ cursor: 'pointer', padding: '0.3rem 0.65rem', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#fff' }}>
            {collapsedSections.transactions ? 'Afficher' : 'Réduire'}
          </button>
        </div>

        {!collapsedSections.transactions && (
          <>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
              <input
                type="text"
                placeholder="Rechercher une description..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                style={{ padding: '0.35rem 0.6rem', minWidth: 220, borderRadius: '6px', border: '1px solid #cbd5e1' }}
              />
              <select value={selectedCategoryFilter} onChange={(e) => setSelectedCategoryFilter(e.target.value)} style={{ padding: '0.35rem 0.6rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}>
                <option value="Toutes">Toutes les catégories</option>
                {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as 'all' | 'expenses' | 'deposits')} style={{ padding: '0.35rem 0.6rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}>
                <option value="all">Tous les types</option>
                <option value="expenses">Dépenses</option>
                <option value="deposits">Dépôts</option>
              </select>
              <select value={periodFilter} onChange={(e) => setPeriodFilter(e.target.value)} style={{ padding: '0.35rem 0.6rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}>
                <option value="Toutes">Toutes les périodes</option>
                {availablePeriods.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              <select value={sortBy} onChange={(e) => setSortBy(e.target.value as 'order' | 'amount-desc' | 'amount-asc' | 'date')} style={{ padding: '0.35rem 0.6rem', borderRadius: '6px', border: '1px solid #cbd5e1' }}>
                <option value="order">Ordre d’importation</option>
                <option value="date">Date</option>
                <option value="amount-desc">Montant (plus élevé)</option>
                <option value="amount-asc">Montant (plus faible)</option>
              </select>
            </div>

            <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '8px', background: '#fff' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid #cbd5e1', textAlign: 'left', background: '#f8fafc' }}>
                    <th style={{ padding: '0.6rem' }}>Date</th>
                    <th style={{ padding: '0.6rem' }}>Description</th>
                    <th style={{ padding: '0.6rem' }}>Montant</th>
                    <th style={{ padding: '0.6rem' }}>Catégorie</th>
                  </tr>
                </thead>
                <tbody>
                  {groupedTransactionsByMonth.map((group) => {
                    const isCollapsed = !!collapsedMonths[group.key];
                    const groupNet = group.items.reduce((sum, tx) => sum + tx.amount, 0);
                    return (
                      <Fragment key={group.key}>
                        <tr style={{ background: '#f1f5f9', borderBottom: '1px solid #cbd5e1' }}>
                          <td colSpan={4} style={{ padding: '0.5rem 0.6rem' }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => toggleMonth(group.key)}
                                style={{ background: 'transparent', border: 'none', padding: 0, fontWeight: 700, cursor: 'pointer', color: '#0f172a' }}
                              >
                                {isCollapsed ? '▸' : '▾'} {group.label} ({group.items.length})
                              </button>
                              <span style={{ fontSize: '0.88rem', fontWeight: 600, color: groupNet < 0 ? '#b91c1c' : '#15803d' }}>
                                Solde du mois : {formatCad(groupNet, true)}
                              </span>
                            </div>
                          </td>
                        </tr>
                        {!isCollapsed &&
                          group.items.map((tx) => (
                            <tr key={tx.id} style={{ borderBottom: '1px solid #e2e8f0' }}>
                              <td style={{ padding: '0.55rem 0.6rem', whiteSpace: 'nowrap' }}>{formatTxDate(tx)}</td>
                              <td style={{ padding: '0.55rem 0.6rem' }}>{tx.description}</td>
                              <td style={{ padding: '0.55rem 0.6rem', whiteSpace: 'nowrap', fontWeight: 600, color: tx.amount < 0 ? '#b91c1c' : '#15803d' }}>
                                {formatCad(tx.amount, true)}
                              </td>
                              <td style={{ padding: '0.55rem 0.6rem' }}>
                                <select value={tx.category} onChange={(e) => void handleCategoryChange(tx.id, e.target.value)} style={{ padding: '0.25rem 0.45rem', borderRadius: '4px', border: '1px solid #cbd5e1' }}>
                                  {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                                </select>
                              </td>
                            </tr>
                          ))}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </main>
  );
}