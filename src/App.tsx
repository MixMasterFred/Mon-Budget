import { useEffect, useMemo, useState } from 'react';
import { extractLinesFromPdf } from './utils/pdfReader';
import { parseRbcTransactions, type Transaction } from './utils/rbcParser';
import {
  clearSavedTransactions,
  loadBudgets,
  loadSavedTransactions,
  saveBudgetLimit,
  saveTransactions,
  updateTransactionCategoryInDb,
  type CategoryBudget,
} from './utils/db';

const CATEGORIES = [
  'À vérifier',
  'Épicerie',
  'Repas / Cafétéria',
  'Pharmacie / Santé',
  'Dépôts / Revenus',
  'Logement / Factures',
  'Transport',
  'Loisirs',
];

export default function App() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [budgets, setBudgets] = useState<CategoryBudget[]>([]);
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('Toutes');
  const [status, setStatus] = useState<string>('Chargement des données locales...');

  useEffect(() => {
    async function init() {
      try {
        const [savedTx, savedBudgets] = await Promise.all([
          loadSavedTransactions(),
          loadBudgets(),
        ]);
        setTransactions(savedTx);
        setBudgets(savedBudgets);
        setStatus(
          savedTx.length > 0
            ? `${savedTx.length} transactions chargées depuis IndexedDB (100 % local).`
            : 'Choisissez un relevé bancaire PDF RBC (100 % local).'
        );
      } catch (err) {
        console.error(err);
        setStatus('Erreur lors de l’ouverture du stockage local IndexedDB.');
      }
    }
    init();
  }, []);

  async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;

    setStatus('Analyse du relevé et sauvegarde locale en cours...');
    try {
      const extracted = await extractLinesFromPdf(file);
      const parsed = parseRbcTransactions(extracted);

      // Évite les doublons exacts si on ré-importe le même fichier
      const existingIds = new Set(transactions.map((t) => t.id));
      const newOnes = parsed.filter((t) => !existingIds.has(t.id));

      await saveTransactions(newOnes);
      const updatedAll = [...transactions, ...newOnes];
      setTransactions(updatedAll);
      setStatus(
        `${newOnes.length} nouvelle(s) transaction(s) ajoutée(s) depuis "${file.name}" (${updatedAll.length} au total dans IndexedDB).`
      );
    } catch (error) {
      console.error(error);
      setStatus('Erreur lors de la lecture du PDF.');
    } finally {
      event.target.value = '';
    }
  }

  async function handleCategoryChange(id: string, newCategory: string) {
    setTransactions((prev) =>
      prev.map((tx) => (tx.id === id ? { ...tx, category: newCategory } : tx))
    );
    await updateTransactionCategoryInDb(id, newCategory);
  }

  async function handleBudgetChange(category: string, valueStr: string) {
    const numeric = Number(valueStr);
    const safeLimit = Number.isNaN(numeric) ? 0 : Math.max(0, numeric);
    setBudgets((prev) =>
      prev.map((b) => (b.category === category ? { ...b, monthlyLimit: safeLimit } : b))
    );
    await saveBudgetLimit(category, safeLimit);
  }

  async function handleClearAll() {
    await clearSavedTransactions();
    setTransactions([]);
    setStatus('Toutes les transactions locales ont été effacées.');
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

    const expenseCategories = budgets.filter((b) => b.category !== 'Dépôts / Revenus');
    return expenseCategories.map((b) => {
      const spent = spentMap.get(b.category) ?? 0;
      const remaining = b.monthlyLimit - spent;
      const ratio = b.monthlyLimit > 0 ? Math.min(100, (spent / b.monthlyLimit) * 100) : 0;
      return {
        category: b.category,
        spent,
        monthlyLimit: b.monthlyLimit,
        remaining,
        ratio,
      };
    });
  }, [transactions, budgets]);

  const visibleTransactions = useMemo(() => {
    if (selectedCategoryFilter === 'Toutes') return transactions;
    return transactions.filter((t) => t.category === selectedCategoryFilter);
  }, [transactions, selectedCategoryFilter]);

  return (
    <main style={{ maxWidth: 1050, margin: '2rem auto', padding: '0 1rem', fontFamily: 'system-ui, sans-serif' }}>
      <h1>Budget PDF Local (RBC)</h1>
      <p>{status}</p>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', alignItems: 'center', marginBottom: '1.5rem' }}>
        <input type="file" accept="application/pdf" onChange={handleFileChange} />
        {transactions.length > 0 && (
          <button
            type="button"
            onClick={handleClearAll}
            style={{ padding: '0.4rem 0.8rem', cursor: 'pointer' }}
          >
            Effacer les transactions locales
          </button>
        )}
      </div>

      <div style={{ display: 'flex', gap: '2rem', margin: '1rem 0 2rem', fontWeight: 'bold', fontSize: '1.05rem' }}>
        <span style={{ color: '#b91c1c' }}>Dépenses : {totalExpenses.toFixed(2)} $</span>
        <span style={{ color: '#15803d' }}>Dépôts : {totalDeposits.toFixed(2)} $</span>
        <span>Solde net : {(totalDeposits - totalExpenses).toFixed(2)} $</span>
      </div>

      <section style={{ marginBottom: '2.5rem' }}>
        <h2>Résumé du budget par catégorie</h2>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}>
              <th style={{ padding: '0.5rem' }}>Catégorie</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>Dépensé</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>Budget mensuel ($)</th>
              <th style={{ padding: '0.5rem', textAlign: 'right' }}>Écart</th>
              <th style={{ padding: '0.5rem', width: 180 }}>Progression</th>
            </tr>
          </thead>
          <tbody>
            {summaryByCategory.map((row) => {
              const isOver = row.monthlyLimit > 0 && row.spent > row.monthlyLimit;
              return (
                <tr key={row.category} style={{ borderBottom: '1px solid #eee' }}>
                  <td style={{ padding: '0.5rem', fontWeight: 500 }}>{row.category}</td>
                  <td style={{ padding: '0.5rem', textAlign: 'right' }}>{row.spent.toFixed(2)} $</td>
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
                    }}
                  >
                    {row.monthlyLimit > 0
                      ? `${row.remaining >= 0 ? '+' : ''}${row.remaining.toFixed(2)} $`
                      : '—'}
                  </td>
                  <td style={{ padding: '0.5rem' }}>
                    {row.monthlyLimit > 0 ? (
                      <div style={{ background: '#e5e7eb', height: 10, borderRadius: 5, overflow: 'hidden' }}>
                        <div
                          style={{
                            width: `${row.ratio}%`,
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
        <section>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
            <h2>Transactions ({visibleTransactions.length})</h2>
            <label>
              Filtrer par catégorie :{' '}
              <select
                value={selectedCategoryFilter}
                onChange={(e) => setSelectedCategoryFilter(e.target.value)}
              >
                <option value="Toutes">Toutes</option>
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid #ccc', textAlign: 'left' }}>
                <th style={{ padding: '0.5rem' }}>Date</th>
                <th style={{ padding: '0.5rem' }}>Description</th>
                <th style={{ padding: '0.5rem', textAlign: 'right' }}>Montant</th>
                <th style={{ padding: '0.5rem' }}>Catégorie</th>
              </tr>
            </thead>
            <tbody>
              {visibleTransactions.map((tx) => (
                <tr key={tx.id} style={{ borderBottom: '1px solid #eee' }}>
                  <td style={{ padding: '0.5rem' }}>{tx.dateLabel}</td>
                  <td style={{ padding: '0.5rem' }}>{tx.description}</td>
                  <td
                    style={{
                      padding: '0.5rem',
                      textAlign: 'right',
                      color: tx.amount < 0 ? '#b91c1c' : '#15803d',
                      fontWeight: 600,
                    }}
                  >
                    {tx.amount.toFixed(2)} $
                  </td>
                  <td style={{ padding: '0.5rem' }}>
                    <select
                      value={tx.category}
                      onChange={(e) => handleCategoryChange(tx.id, e.target.value)}
                    >
                      {CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}