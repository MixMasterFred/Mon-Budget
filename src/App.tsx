import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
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

const CATEGORIES = [
  ...OFFICIAL_CATEGORIES,
  'Hypothèque',
  'Taxes Municipales',
  'Déneigement',
  'Prêt Auto',
  'Prêt Personnel',
];
const MONTHS_FR = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];

const cad = (n: number, signed = false) => {
  const abs = Math.abs(n).toLocaleString('fr-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (Object.is(Math.sign(n), -1)) return `-${abs} $`;
  if (signed && Math.sign(n) === 1) return `+${abs} $`;
  return `${abs} $`;
};

const fmtDate = (tx: Transaction) => {
  const raw = (tx.date ?? '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return raw || '—';
  const idx = Number.parseInt(m[2], 10) - 1;
  return idx >= 0 && idx < 12 ? `${Number.parseInt(m[3], 10)} ${MONTHS_FR[idx]} ${m[1]}` : raw;
};

const merchantKey = (desc: string) =>
  desc.toLowerCase().replace(/[#*]\s*[a-z0-9-]+$/i, '').replace(/\b\d{4,}\b/g, ' ').replace(/\s+/g, ' ').trim();

const periodLabel = (tx: Transaction) => {
  const m = tx.id.match(/^cibc-(.+?)-\d+-/i);
  if (m?.[1]) {
    const raw = m[1].replace(/_/g, ' ').trim();
    return raw.length > 32 ? `${raw.slice(0, 29).trim()}…` : raw;
  }
  if (tx.id.toLowerCase().startsWith('cibc-')) return 'Carte CIBC';
  if (tx.id.toLowerCase().startsWith('csv-')) return tx.sourceFileName || 'Import CSV';
  return 'Relevé RBC';
};

const monthKeyOf = (dateStr?: string) => {
  const m = (dateStr ?? '').trim().match(/^(\d{4})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : 'sans-date';
};

const monthLabelOf = (dateStr?: string, shortYear = false) => {
  const m = (dateStr ?? '').trim().match(/^(\d{4})-(\d{2})/);
  if (!m) return shortYear ? 'Non daté' : 'Date non précisée';
  const idx = Number.parseInt(m[2], 10) - 1;
  const yr = shortYear ? m[1].slice(2) : m[1];
  return idx >= 0 && idx < 12 ? `${MONTHS_FR[idx]} ${yr}` : `${m[2]}/${yr}`;
};
const ruleKeyOf=(tx:Pick<Transaction,"description"|"amount">)=>{const mk=merchantKey(tx.description);return mk.includes("versement sur hypotheque")||mk.includes("versement sur hypothèque")?`${mk}|${Math.abs(tx.amount).toFixed(2)}`:mk;};
const ccMonths:Record<string,string>={jan:"01",janv:"01",fev:"02",fevr:"02",mar:"03",mars:"03",avr:"04",apr:"04",mai:"05",may:"05",juin:"06",jun:"06",juil:"07",jul:"07",aou:"08",aout:"08",aug:"08",sep:"09",sept:"09",oct:"10",nov:"11",dec:"12"};function fixCreditCardTx(tx:Transaction,fileName?:string):Transaction{const raw=(tx.description||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();const dm=raw.match(/\b(jan|janv|fev|fevr|fevo|mar|mars|avr|apr|mai|may|juin|jun|juil|jul|aou|aout|aug|sep|sept|oct|nov|dec)\s*(\d{1,2})\b/);if(!dm||raw.includes("versement sur hypotheque")||raw.includes("depot auto"))return tx;const yrMatch=(fileName||"").match(/\b(20\d{2})\b/);const year=yrMatch?yrMatch[1]:"2026";const mm=ccMonths[dm[1]]||"01";const dd=String(Number(dm[2])).padStart(2,"0");const isRefund=/\b(remboursement|credit|refund|paiement recu)\b/.test(raw);const amount=isRefund?Math.abs(tx.amount):-Math.abs(tx.amount);const category=amount<0&&tx.category==="Dépôts / Revenus"?"À vérifier":tx.category;return{...tx,date:`${year}-${mm}-${dd}`,amount,category};}

function fixSentTx(tx: Transaction, fileName?: string): Transaction {
  const rawDesc = tx.description || "";
  const norm = rawDesc.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  let amount = tx.amount;
  if (norm.includes("virement envoy")) {
    amount = -Math.abs(tx.amount);
  }

  let date = tx.date;
  const months: Record<string, string> = {
    jan: "01", janv: "01",
    fev: "02", fevr: "02", fevo: "02",
    mar: "03", mars: "03",
    avr: "04", apr: "04",
    mai: "05", may: "05",
    juin: "06", jun: "06",
    juil: "07", jul: "07",
    aou: "08", aout: "08", aug: "08",
    sep: "09", sept: "09",
    oct: "10",
    nov: "11",
    dec: "12"
  };

  const dm = norm.match(/(?:^|\b|[^a-z])(\d{1,2})\s*(fevo|fevr?|janv?|mars?|avr|apr|mai|may|juin|jun|juil|jul|aou|aout|aug|sep|sept?|oct|nov|dec)(?:\b|[^a-z]|\d|$)/i);
  if (dm) {
    const day = String(Number(dm[1])).padStart(2, "0");
    const monthKey = dm[2].toLowerCase();
    const mm = months[monthKey];
    const yrMatch = (fileName || "").match(/\b(20\d{2})\b/) || (tx.date || "").match(/^(\d{4})/);
    const year = yrMatch ? yrMatch[1] : "2026";
    if (mm) {
      date = year + "-" + mm + "-" + day;
    }
  }

  const category = amount < 0 && tx.category === "Dépôts / Revenus" ? "À vérifier" : tx.category;
  return { ...tx, date, amount, category };
}
export default function App() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const loadedRef = useRef(false);
  const csvRef = useRef<HTMLInputElement | null>(null);
  const jsonRef = useRef<HTMLInputElement | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const [budgets, setBudgets] = useState<CategoryBudget[]>([]);
  const [rules, setRules] = useState<Record<string, string>>({});
  const [catFilter, setCatFilter] = useState('Toutes');
  const [typeFilter, setTypeFilter] = useState<'all' | 'expenses' | 'deposits'>('all');
  const [periodFilter, setPeriodFilter] = useState('Toutes');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'order' | 'amount-desc' | 'amount-asc' | 'date'>('order');
  const [status, setStatus] = useState('Chargement des données locales...');
  const [backupMsg, setBackupMsg] = useState('');
  const [lastBatch, setLastBatch] = useState<{ batchId: string; fileName: string; count: number } | null>(null);
  const [selMonth, setSelMonth] = useState('all');
  const [selCat, setSelCat] = useState('all');
  const [compareCat, setCompareCat] = useState<string>(CATEGORIES[0] || '');
  const [xyCat, setXyCat] = useState<string>(CATEGORIES[0] || '');
  const [xyYear, setXyYear] = useState<string>('all');

  const isExcludedAnalysisCat = (cat?: string) => {
    const norm = (cat || '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ');
    return (
      norm === 'paiement credit' ||
      norm === 'paiements credit' ||
      norm === 'autre' ||
      norm === 'autres' ||
    norm === 'depense personnelle' ||
      norm === 'depenses personnelle' ||
      norm === 'depenses personnelles'
    );
  };

  useEffect(() => {
    void (async () => {
      try {
        const [tx, bdg, rls] = await Promise.all([loadSavedTransactions(), loadBudgets(), loadCategoryRules()]);
        setTransactions(tx);
        loadedRef.current = true;
        setBudgets(bdg);
        setRules(rls);
        setStatus(
          tx.length
            ? `${tx.length} transactions chargées depuis IndexedDB (${Object.keys(rls).length} règle(s), 100 % local).`
            : 'Choisissez un ou plusieurs relevés PDF RBC, carte CIBC ou fichiers CSV (100 % local).'
        );
      } catch (e) {
        console.error(e);
        loadedRef.current = true;
        setStatus('Erreur lors de l’ouverture du stockage local IndexedDB.');
      }
    })();
  }, []);

  useEffect(() => {
    if (loadedRef.current) void saveTransactions(transactions);
  }, [transactions]);

  async function importBatch(files: File[], kind: 'pdf' | 'csv') {
    if (!files.length) return;
    setStatus(`Importation de ${files.length} fichier(s) ${kind.toUpperCase()}...`);
    try {
      const seen = new Set(transactions.map((t) => t.id));
      const added: Transaction[] = [];
      let autoCount = 0;
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const batchId = `${kind}-${Date.now()}-${i}`;
        const parsed =
          kind === 'pdf'
            ? await (async () => {
                const lines = await extractLinesFromPdf(file);
                return detectStatementType(lines.map((l) => l.text).join('\n')) === 'cibc-credit'
                  ? parseCibcCreditCard(lines)
                  : parseRbcTransactions(lines, batchId, file.name);
              })()
            : parseCsvTransactions(await file.text(), batchId, file.name);
        for (const tx of parsed) {
          if (seen.has(tx.id)) continue;
          seen.add(tx.id);
          const ftx = fixCreditCardTx(tx, file.name);
          const mk = merchantKey(ftx.description);
          const learned = rules[ruleKeyOf(ftx)] ?? rules[mk];
          const isPay = /paypal/i.test(ftx.description);
          const fAmt = isPay ? -Math.abs(ftx.amount) : ftx.amount;
          const fCat = isPay && (!learned || learned === "Dépôts / Revenus") ? "À vérifier" : (learned ?? ftx.category);
          const __s = fixSentTx(ftx, file.name);
          added.push({ ...__s, date: __s.date, amount: __s.amount < 0 ? __s.amount : fAmt, category: __s.amount < 0 && fCat === "Dépôts / Revenus" ? "À vérifier" : fCat, sourceBatchId: batchId, sourceFileName: file.name });
        }
      }
      const next = [...transactions, ...added];
      setTransactions(next);
      if (added.length) {
        const last = added[added.length - 1];
        const bId = last.sourceBatchId ?? '';
        setLastBatch({ batchId: bId, fileName: last.sourceFileName ?? 'dernier fichier', count: added.filter((t) => t.sourceBatchId === bId).length });
      }
      setStatus(`${added.length} transaction(s) ${kind.toUpperCase()} ajoutée(s), ${autoCount} classée(s) auto (${next.length} total).`);
    } catch (e) {
      console.error(e);
      setStatus(`Erreur lors de la lecture des ${kind.toUpperCase()}.`);
    }
  }

  async function onCategoryChange(id:string,newCat:string){const target=transactions.find((t)=>t.id===id);if(!target)return;const rk=ruleKeyOf(target);if(rk){const nextRules={...rules,[rk]:newCat};setRules(nextRules);await saveCategoryRule(rk,newCat);}const ids:string[]=[];setTransactions((prev)=>prev.map((tx)=>{if(tx.id===id||(rk&&ruleKeyOf(tx)===rk)){ids.push(tx.id);return{...tx,category:newCat};}return tx;}));await Promise.all(ids.map((txId)=>updateTransactionCategoryInDb(txId,newCat)));}

  async function onBudgetChange(category: string, val: string) {
    const num = Number(val);
    const limit = val.trim() === '' || Number.isNaN(num) ? 0 : Math.max(0, num);
    setBudgets((prev) => (prev.some((b) => b.category === category) ? prev.map((b) => (b.category === category ? { ...b, monthlyLimit: limit } : b)) : [...prev, { category, monthlyLimit: limit }]));
    await saveBudgetLimit(category, limit);
  }

  async function onUndoLast() {
    if (!lastBatch) return;
    const rem = transactions.filter((t) => (lastBatch.batchId && t.sourceBatchId ? t.sourceBatchId !== lastBatch.batchId : t.sourceFileName !== lastBatch.fileName));
    const diff = transactions.length - rem.length;
    setTransactions(rem);
    await saveTransactions(rem);
    setStatus(`${diff} transaction(s) retirée(s) de « ${lastBatch.fileName} » (${rem.length} total).`);
    setLastBatch(null);
  }

  async function onClearAll() {
    await clearSavedTransactions();
    setTransactions([]);
    setPeriodFilter('Toutes');
    setSearch('');
    setBackupMsg('');
    setLastBatch(null);
    setSelMonth('all');
    setSelCat('all');
    setStatus('Transactions locales effacées (règles conservées).');
  }

  function downloadFile(content: string, mime: string, ext: string, msg: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `budget-${new Date().toISOString().slice(0, 10)}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
    setBackupMsg(msg);
  }

  const totalExpenses = useMemo(() => transactions.filter((t) => t.amount < 0 && !isExcludedAnalysisCat(t.category)).reduce((s, t) => s + Math.abs(t.amount), 0), [transactions]);
  const totalDeposits = useMemo(() => transactions.filter((t) => t.amount > 0 && !isExcludedAnalysisCat(t.category)).reduce((s, t) => s + t.amount, 0), [transactions]);
  const totalBudgets = useMemo(() => budgets.filter((b) => b.category !== 'Dépôts / Revenus' && !isExcludedAnalysisCat(b.category)).reduce((s, b) => s + b.monthlyLimit, 0), [budgets]);
  const netBalance = totalDeposits - totalExpenses;

  const summaryRows = useMemo(() => {
    const spentMap = new Map<string, number>();
    for (const tx of transactions) {
      if (tx.amount < 0 && !isExcludedAnalysisCat(tx.category)) {
        spentMap.set(tx.category, (spentMap.get(tx.category) ?? 0) + Math.abs(tx.amount));
      }
    }
    const known = new Set(budgets.map((b) => b.category));
    const cats = Array.from(
      new Set([
        ...budgets.filter((b) => b.category !== 'Dépôts / Revenus' && !isExcludedAnalysisCat(b.category)).map((b) => b.category),
        ...CATEGORIES.filter((c) => c !== 'Dépôts / Revenus' && !isExcludedAnalysisCat(c) && !known.has(c)),
        ...Array.from(spentMap.keys()).filter((c) => c !== 'Dépôts / Revenus' && !isExcludedAnalysisCat(c)),
      ])
    );
    return cats.map((category) => {
      const monthlyLimit = budgets.find((b) => b.category === category)?.monthlyLimit ?? 0;
      const spent = spentMap.get(category) ?? 0;
      return { category, spent, monthlyLimit, remaining: monthlyLimit - spent, share: totalExpenses > 0 ? (spent / totalExpenses) * 100 : 0 };
    });
  }, [transactions, budgets, totalExpenses]);

  const periods = useMemo(() => Array.from(new Set(transactions.map(periodLabel))), [transactions]);

  const visibleTx = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = transactions.filter((t) => {
      if (catFilter !== 'Toutes' && t.category !== catFilter) return false;
      if (selCat !== 'all' && t.category !== selCat) return false;
      if (selMonth !== 'all' && monthKeyOf(t.date) !== selMonth) return false;
      if (typeFilter === 'expenses' && t.amount >= 0) return false;
      if (typeFilter === 'deposits' && t.amount <= 0) return false;
      if (periodFilter !== 'Toutes' && periodLabel(t) !== periodFilter) return false;
      if (q && !t.description.toLowerCase().includes(q)) return false;
      return true;
    });
    if (sortBy === 'amount-desc') return [...list].sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    if (sortBy === 'amount-asc') return [...list].sort((a, b) => Math.abs(a.amount) - Math.abs(b.amount));
    if (sortBy === 'date') return [...list].sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '', 'fr'));
    return list;
  }, [transactions, catFilter, selCat, selMonth, typeFilter, periodFilter, search, sortBy]);

  const groupedTx = useMemo(() => {
    const map = new Map<string, { key: string; label: string; items: Transaction[] }>();
    for (const tx of visibleTx) {
      const k = monthKeyOf(tx.date);
      const cur = map.get(k);
      if (cur) cur.items.push(tx);
      else map.set(k, { key: k, label: monthLabelOf(tx.date), items: [tx] });
    }
    return Array.from(map.values());
  }, [visibleTx]);

  const catChart = useMemo(() => {
    const map = new Map<string, number>();
    for (const tx of transactions) {
      if (isExcludedAnalysisCat(tx.category) || tx.amount >= 0) continue;
      if (selMonth !== 'all' && monthKeyOf(tx.date) !== selMonth) continue;
      map.set(tx.category, (map.get(tx.category) ?? 0) + Math.abs(tx.amount));
    }
    const items = Array.from(map.entries())
      .map(([category, amount]) => {
        const monthlyLimit = budgets.find((b) => b.category === category)?.monthlyLimit ?? 0;
        return { category, amount, monthlyLimit, overBudget: monthlyLimit > 0 && amount > monthlyLimit, share: totalExpenses > 0 ? (amount / totalExpenses) * 100 : 0 };
      })
      .sort((a, b) => b.amount - a.amount);
    const maxScale = items.reduce((m, r) => Math.max(m, r.amount, r.monthlyLimit), 0);
    return { items, maxScale };
  }, [transactions, budgets, totalExpenses, selMonth]);

  const monthRows = useMemo(() => {
    const map = new Map<string, { key: string; label: string; fullLabel: string; expenses: number; deposits: number }>();
    for (const tx of transactions) {
      if (isExcludedAnalysisCat(tx.category)) continue;
      if (selCat !== 'all' && tx.category !== selCat) continue;
      const k = monthKeyOf(tx.date);
      const prev = map.get(k) ?? { key: k, label: monthLabelOf(tx.date, true), fullLabel: monthLabelOf(tx.date), expenses: 0, deposits: 0 };
      if (tx.amount < 0) prev.expenses += Math.abs(tx.amount);
      else if (tx.amount > 0) prev.deposits += tx.amount;
      map.set(k, prev);
    }
    const items = Array.from(map.values())
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((m) => ({ ...m, net: m.deposits - m.expenses }));
    const maxVal = items.reduce((m, r) => Math.max(m, r.expenses, r.deposits), 0);
    return { items, maxVal };
  }, [transactions, selCat]);

  const topMerchants = useMemo(() => {
    const map = new Map<string, { merchant: string; count: number; total: number }>();
    for (const tx of transactions) {
      if (tx.amount >= 0 || isExcludedAnalysisCat(tx.category)) continue;
      if (selMonth !== 'all' && monthKeyOf(tx.date) !== selMonth) continue;
      if (selCat !== 'all' && tx.category !== selCat) continue;
      const k = merchantKey(tx.description) || tx.description.trim();
      const prev = map.get(k) ?? { merchant: tx.description.trim(), count: 0, total: 0 };
      prev.count += 1;
      prev.total += Math.abs(tx.amount);
      map.set(k, prev);
    }
    return Array.from(map.values()).sort((a, b) => b.total - a.total).slice(0, 8);
  }, [transactions, selMonth, selCat]);


  const catMonthlyComparison = useMemo(() => {
    if (!compareCat) return [];
    const map = new Map<string, { key: string; label: string; spent: number; count: number }>();
    for (const tx of transactions) {
      if (tx.category !== compareCat || tx.amount >= 0) continue;
      const k = monthKeyOf(tx.date);
      const cur = map.get(k) ?? { key: k, label: monthLabelOf(tx.date), spent: 0, count: 0 };
      cur.spent += Math.abs(tx.amount);
      cur.count += 1;
      map.set(k, cur);
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.key.localeCompare(b.key));
    return sorted.map((row, idx) => {
      const prev = idx > 0 ? sorted[idx - 1] : null;
      const diff = prev ? row.spent - prev.spent : null;
      const pct = prev && prev.spent > 0 ? ((row.spent - prev.spent) / prev.spent) * 100 : null;
      return { ...row, diff, pct };
    });
  }, [transactions, compareCat]);

  const catYearlyComparison = useMemo(() => {
    if (!compareCat) return [];
    const map = new Map<string, { year: string; spent: number; count: number; months: Set<string> }>();
    for (const tx of transactions) {
      if (tx.category !== compareCat || tx.amount >= 0) continue;
      const m = (tx.date ?? '').trim().match(/^(\d{4})-(\d{2})/);
      const yr = m ? m[1] : 'Sans année';
      const cur = map.get(yr) ?? { year: yr, spent: 0, count: 0, months: new Set<string>() };
      cur.spent += Math.abs(tx.amount);
      cur.count += 1;
      if (m) cur.months.add(`${m[1]}-${m[2]}`);
      map.set(yr, cur);
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.year.localeCompare(b.year));
    return sorted.map((row, idx) => {
      const prev = idx > 0 ? sorted[idx - 1] : null;
      const diff = prev ? row.spent - prev.spent : null;
      const pct = prev && prev.spent > 0 ? ((row.spent - prev.spent) / prev.spent) * 100 : null;
      const avgMonthly = row.months.size > 0 ? row.spent / row.months.size : row.spent;
      return { year: row.year, spent: row.spent, count: row.count, monthCount: row.months.size, avgMonthly, diff, pct };
    });
  }, [transactions, compareCat]);

  const compareBudgetLimit = useMemo(
    () => budgets.find((b) => b.category === compareCat)?.monthlyLimit ?? 0,
    [budgets, compareCat]
  );

  const globalBudgetPie = useMemo(() => {
    const palette = [
      '#0f766e', '#2563eb', '#dc2626', '#d97706', '#7c3aed',
      '#db2777', '#0891b2', '#4f46e5', '#65a30d', '#ea580c',
      '#0d9488', '#9333ea',
    ];
    const rawSlices = budgets
      .filter((b) => b.category !== 'Dépôts / Revenus' && !isExcludedAnalysisCat(b.category) && Number(b.monthlyLimit) > 0)
      .map((b) => ({ category: b.category, amount: Number(b.monthlyLimit) }))
      .sort((a, b) => b.amount - a.amount);

    const total = rawSlices.reduce((sum, s) => sum + s.amount, 0);
    let cumAngle = 0;

    const slices = rawSlices.map((s, idx) => {
      const share = total > 0 ? (s.amount / total) * 100 : 0;
      const sweep = total > 0 ? (s.amount / total) * 360 : 0;
      const startAngle = cumAngle;
      const endAngle = cumAngle + sweep;
      cumAngle = endAngle;

      const cx = 110;
      const cy = 110;
      const r = 96;
      const toRad = (deg: number) => ((deg - 90) * Math.PI) / 180;
      const x1 = cx + r * Math.cos(toRad(startAngle));
      const y1 = cy + r * Math.sin(toRad(startAngle));
      const x2 = cx + r * Math.cos(toRad(endAngle));
      const y2 = cy + r * Math.sin(toRad(endAngle));
      const largeArc = sweep > 180 ? 1 : 0;

      const pathData =
        rawSlices.length === 1 || sweep >= 359.999
          ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 0 ${cx - 0.01} ${cy - r} Z`
          : `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;

      return { ...s, share, pathData, color: palette[idx % palette.length] };
    });

    return { slices, total };
  }, [budgets]);

  const activeXyCat = selCat !== 'all' ? selCat : xyCat;

  const xyAvailableYears = useMemo(() => {
    const years = new Set<string>();
    for (const tx of transactions) {
      const k = monthKeyOf(tx.date);
      if (k !== 'sans-date') {
        const yr = k.slice(0, 4);
        if (/^d{4}$/.test(yr)) years.add(yr);
      }
    }
    return Array.from(years).sort((a, b) => b.localeCompare(a));
  }, [transactions]);

  const xyChartData = useMemo(() => {
    const allMonthKeys = Array.from(
      new Set(
        transactions
          .map((t) => monthKeyOf(t.date))
          .filter((k) => k !== 'sans-date' && (xyYear === 'all' || k.startsWith(xyYear + '-')))
      )
    ).sort((a, b) => a.localeCompare(b));

    const spentByMonth = new Map<string, number>();
    for (const tx of transactions) {
      if (tx.category !== activeXyCat || tx.amount >= 0) continue;
      const k = monthKeyOf(tx.date);
      if (k === 'sans-date') continue;
      if (xyYear !== 'all' && !k.startsWith(xyYear + '-')) continue;
      spentByMonth.set(k, (spentByMonth.get(k) ?? 0) + Math.abs(tx.amount));
    }

    const monthlyLimit = budgets.find((b) => b.category === activeXyCat)?.monthlyLimit ?? 0;
    const points = allMonthKeys.map((k) => ({
      key: k,
      label: monthLabelOf(`${k}-01`, true),
      fullLabel: monthLabelOf(`${k}-01`),
      amount: spentByMonth.get(k) ?? 0,
    }));

    const maxVal = points.reduce((m, p) => Math.max(m, p.amount), monthlyLimit);
    return { points, maxVal, monthlyLimit };
  }, [transactions, budgets, activeXyCat, xyYear]);

  const exportCsv = () => {
    const rows = visibleTx.length ? visibleTx : transactions;
    if (!rows.length) return;
    const esc = (v: string | number) => `"${String(v).split('"').join('""')}"`;
    const head = ['Période / Relevé', 'Date', 'Description', 'Montant ($)', 'Catégorie'].map(esc).join(';');
    const body = rows.map((tx) => [periodLabel(tx), tx.date ?? fmtDate(tx), tx.description, tx.amount.toFixed(2).replace('.', ','), tx.category].map(esc).join(';'));
    downloadFile('\uFEFF' + [head, ...body].join('\n'), 'text/csv;charset=utf-8;', 'csv', 'Export CSV généré.');
  };

  const exportJson = () => downloadFile(JSON.stringify({ exportedAt: new Date().toISOString(), transactions, budgets, categoryRules: rules }, null, 2), 'application/json', 'json', 'Sauvegarde JSON exportée.');

  async function importJson(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (Array.isArray(data.transactions)) {
        setTransactions(data.transactions);
        await saveTransactions(data.transactions);
      }
      if (Array.isArray(data.budgets)) {
        setBudgets(data.budgets);
        for (const b of data.budgets) if (b?.category) await saveBudgetLimit(b.category, Number(b.monthlyLimit) || 0);
      }
      if (data.categoryRules && typeof data.categoryRules === 'object') {
        setRules(data.categoryRules);
        for (const [k, v] of Object.entries(data.categoryRules)) if (typeof v === 'string') await saveCategoryRule(k, v);
      }
      setBackupMsg('Sauvegarde JSON restaurée avec succès.');
    } catch (err) {
      console.error(err);
      setBackupMsg('Fichier JSON invalide.');
    } finally {
      e.target.value = '';
    }
  }

  const card = { border: '1px solid #e2e8f0', borderRadius: 8, padding: '0.9rem', background: '#fff' } as const;
  const btn = { padding: '0.35rem 0.7rem', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', cursor: 'pointer' } as const;

  return (
    <main style={{ maxWidth: 1120, margin: '2rem auto', padding: '0 1rem', fontFamily: 'system-ui, sans-serif' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        <h1 style={{ margin: 0 }}>Budget PDF Local</h1>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" style={btn} onClick={() => setCollapsed({ charts: true, summary: true, tx: true })}>Tout réduire</button>
          <button type="button" style={btn} onClick={() => setCollapsed({ charts: false, summary: false, tx: false })}>Tout développer</button>
        </div>
      </div>

      <p style={{ color: '#334155' }}>{status}</p>

      <section style={{ ...card, marginBottom: '1.25rem' }}>
        <h2 style={{ margin: '0 0 0.65rem', fontSize: '1.05rem' }}>Importation PDF / CSV et export</h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center' }}>
          <input type="file" accept="application/pdf" multiple onChange={(e) => { const fl = e.target.files ? Array.from(e.target.files) : []; e.target.value = ''; void importBatch(fl, 'pdf'); }} />
          <input ref={csvRef} type="file" accept=".csv,text/csv" multiple style={{ display: 'none' }} onChange={(e) => { const fl = e.target.files ? Array.from(e.target.files) : []; e.target.value = ''; void importBatch(fl, 'csv'); }} />
          <input ref={jsonRef} type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={(e) => void importJson(e)} />
          <button type="button" style={{ ...btn, borderColor: '#0f766e', background: '#f0fdfa', color: '#0f766e', fontWeight: 600 }} onClick={() => csvRef.current?.click()}>Importer CSV</button>
          <button type="button" style={btn} onClick={exportCsv}>Exporter en CSV ({visibleTx.length})</button>
          <button type="button" style={btn} onClick={exportJson}>Exporter JSON</button>
          <button type="button" style={btn} onClick={() => jsonRef.current?.click()}>Importer JSON</button>
          {lastBatch && (
            <button type="button" style={{ ...btn, borderColor: '#f59e0b', background: '#fffbeb', color: '#92400e', fontWeight: 600 }} onClick={() => void onUndoLast()}>
              Effacer dernier fichier ({lastBatch.fileName})
            </button>
          )}
          <button type="button" style={{ ...btn, borderColor: '#fecaca', background: '#fef2f2', color: '#991b1b' }} onClick={() => void onClearAll()}>Effacer les transactions locales</button>
        </div>
        {backupMsg && <p style={{ margin: '0.55rem 0 0', fontSize: '0.88rem', color: '#0f766e', fontWeight: 500 }}>{backupMsg}</p>}
      </section>

      <section style={{ marginBottom: '1.25rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.75rem' }}>
        <div style={card}><div style={{ fontSize: '0.8rem', color: '#64748b' }}>Total dépenses</div><div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#b91c1c' }}>{cad(-totalExpenses, true)}</div></div>
        <div style={card}><div style={{ fontSize: '0.8rem', color: '#64748b' }}>Total dépôts</div><div style={{ fontSize: '1.15rem', fontWeight: 700, color: '#15803d' }}>{cad(totalDeposits, true)}</div></div>
        <div style={card}><div style={{ fontSize: '0.8rem', color: '#64748b' }}>Solde net global</div><div style={{ fontSize: '1.15rem', fontWeight: 700, color: netBalance >= 0 ? '#15803d' : '#b91c1c' }}>{cad(netBalance, true)}</div></div>
        <div style={card}><div style={{ fontSize: '0.8rem', color: '#64748b' }}>Budgets mensuels</div><div style={{ fontSize: '1.15rem', fontWeight: 700 }}>{cad(totalBudgets)}</div></div>
        <div style={card}><div style={{ fontSize: '0.8rem', color: '#64748b' }}>Transactions</div><div style={{ fontSize: '1.15rem', fontWeight: 700 }}>{visibleTx.length} / {transactions.length}</div></div>
      </section>

      <section style={{ marginBottom: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Graphiques et analyses</h2>
            {(selMonth !== 'all' || selCat !== 'all') && (
              <button type="button" style={{ ...btn, borderColor: '#0284c7', background: '#e0f2fe', color: '#0369a1', fontWeight: 600, fontSize: '0.8rem' }} onClick={() => { setSelMonth('all'); setSelCat('all'); }}>
                Réinitialiser ({selMonth !== 'all' ? selMonth : ''}{selMonth !== 'all' && selCat !== 'all' ? ' · ' : ''}{selCat !== 'all' ? selCat : ''}) ×
              </button>
            )}
          </div>
          <button type="button" style={btn} onClick={() => setCollapsed((p) => ({ ...p, charts: !p.charts }))}>{collapsed.charts ? 'Afficher' : 'Réduire'}</button>
        </div>

        {!collapsed.charts && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1rem' }}>
              <div style={{ ...card, gridColumn: '1 / -1' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', marginBottom: '0.65rem' }}>
                  <h3 style={{ margin: 0, fontSize: '0.96rem', color: '#0f172a' }}>Évolution mensuelle (XY) — {activeXyCat}</h3>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <label htmlFor="xy-year-select" style={{ fontSize: '0.84rem', color: '#475569' }}>Année :</label>
                    <select
                      id="xy-year-select"
                      value={xyYear}
                      onChange={(e) => setXyYear(e.target.value)}
                      style={{ padding: '0.3rem 0.5rem', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: '0.84rem' }}
                    >
                      <option value="all">Toutes les années</option>
                      {xyAvailableYears.map((yr) => (
                        <option key={yr} value={yr}>{yr}</option>
                      ))}
                    </select>
                    <label htmlFor="xy-cat-select" style={{ fontSize: '0.84rem', color: '#475569' }}>Catégorie :</label>
                    <select
                      id="xy-cat-select"
                      value={activeXyCat}
                      onChange={(e) => {
                        setXyCat(e.target.value);
                        if (selCat !== 'all') setSelCat(e.target.value);
                      }}
                      style={{ padding: '0.3rem 0.5rem', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: '0.84rem' }}
                    >
                      {CATEGORIES.filter((c) => c !== 'Dépôts / Revenus').map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                    {xyChartData.monthlyLimit > 0 && (
                      <span style={{ fontSize: '0.8rem', color: '#0f766e', fontWeight: 600 }}>--- Limite : {cad(xyChartData.monthlyLimit)}</span>
                    )}
                  </div>
                </div>

                {xyChartData.points.length === 0 ? (
                  <p style={{ color: '#64748b', margin: 0, fontSize: '0.85rem' }}>Aucun mois daté disponible.</p>
                ) : (() => {
                  const W = 760;
                  const H = 240;
                  const padL = 68;
                  const padR = 24;
                  const padT = 18;
                  const padB = 42;
                  const plotW = W - padL - padR;
                  const plotH = H - padT - padB;
                  const maxY = xyChartData.maxVal > 0 ? xyChartData.maxVal * 1.12 : 100;
                  const n = xyChartData.points.length;

                  const getX = (idx: number) => (n === 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW);
                  const getY = (val: number) => padT + plotH - (val / maxY) * plotH;

                  const coords = xyChartData.points.map((pt, i) => ({ ...pt, x: getX(i), y: getY(pt.amount) }));
                  const polylinePoints = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
                  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({ val: maxY * t, y: getY(maxY * t) }));
                  const limitY = xyChartData.monthlyLimit > 0 ? getY(xyChartData.monthlyLimit) : null;

                  return (
                    <div style={{ overflowX: 'auto' }}>
                      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', minWidth: 520, height: 'auto', display: 'block' }}>
                        {yTicks.map((tk, i) => (
                          <g key={i}>
                            <line x1={padL} y1={tk.y} x2={W - padR} y2={tk.y} stroke="#e2e8f0" strokeWidth="1" />
                            <text x={padL - 8} y={tk.y + 4} textAnchor="end" fontSize="11" fill="#64748b">
                              {Math.round(tk.val).toLocaleString('fr-CA')} $
                            </text>
                          </g>
                        ))}
                        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#94a3b8" strokeWidth="1.2" />
                        <line x1={padL} y1={padT + plotH} x2={W - padR} y2={padT + plotH} stroke="#94a3b8" strokeWidth="1.2" />
                        {limitY !== null && (
                          <line x1={padL} y1={limitY} x2={W - padR} y2={limitY} stroke="#0f766e" strokeWidth="1.5" strokeDasharray="5 4" />
                        )}
                        {coords.length > 1 && (
                          <polyline fill="none" stroke="#2563eb" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" points={polylinePoints} />
                        )}
                        {coords.map((c) => {
                          const over = xyChartData.monthlyLimit > 0 && c.amount > xyChartData.monthlyLimit;
                          return (
                            <g key={c.key}>
                              <circle
                                cx={c.x}
                                cy={c.y}
                                r={5}
                                fill={over ? '#dc2626' : '#2563eb'}
                                stroke="#ffffff"
                                strokeWidth="1.5"
                                style={{ cursor: 'pointer' }}
                                onClick={() => setSelMonth((p) => (p === c.key ? 'all' : c.key))}
                              >
                                <title>{c.fullLabel} : {cad(c.amount)}</title>
                              </circle>
                              <text x={c.x} y={c.y - 9} textAnchor="middle" fontSize="10" fontWeight="600" fill={over ? '#b91c1c' : '#1e293b'}>
                                {c.amount > 0 ? `${Math.round(c.amount)} $` : ''}
                              </text>
                              <text x={c.x} y={padT + plotH + 18} textAnchor="middle" fontSize="11" fill="#475569">
                                {c.label}
                              </text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  );
                })()}
              </div>

              <div style={card}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem', marginBottom: '0.65rem' }}>
                  <h3 style={{ margin: 0, fontSize: '0.96rem', color: '#0f172a' }}>Budget global par catégorie</h3>
                  <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#0f172a' }}>{cad(globalBudgetPie.total)}</span>
                </div>
                {globalBudgetPie.slices.length === 0 ? (
                  <p style={{ color: '#64748b', margin: 0, fontSize: '0.85rem' }}>Aucune limite de budget définie pour le moment.</p>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                    <svg width="220" height="220" viewBox="0 0 220 220" style={{ flexShrink: 0 }}>
                      {globalBudgetPie.slices.map((sl) => {
                        const active = selCat === sl.category;
                        return (
                          <path
                            key={sl.category}
                            d={sl.pathData}
                            fill={sl.color}
                            stroke={active ? '#0f172a' : '#ffffff'}
                            strokeWidth={active ? 2.5 : 1.5}
                            style={{ cursor: 'pointer', opacity: selCat !== 'all' && !active ? 0.55 : 1 }}
                            onClick={() => setSelCat((p) => (p === sl.category ? 'all' : sl.category))}
                          >
                            <title>{sl.category} : {cad(sl.amount)} ({sl.share.toFixed(1)} % du budget global)</title>
                          </path>
                        );
                      })}
                    </svg>
                    <div style={{ flex: 1, minWidth: 180, display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.82rem' }}>
                      {globalBudgetPie.slices.map((sl) => {
                        const active = selCat === sl.category;
                        return (
                          <div
                            key={sl.category}
                            onClick={() => setSelCat((p) => (p === sl.category ? 'all' : sl.category))}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '0.4rem',
                              padding: '0.2rem 0.35rem',
                              borderRadius: 5,
                              cursor: 'pointer',
                              background: active ? '#eff6ff' : 'transparent',
                              fontWeight: active ? 700 : 400,
                            }}
                          >
                            <span style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              <span style={{ width: 10, height: 10, borderRadius: 2, background: sl.color, flexShrink: 0 }} />
                              <span>{sl.category}</span>
                            </span>
                            <span style={{ whiteSpace: 'nowrap', color: '#334155' }}>
                              <strong>{sl.share.toFixed(1)} %</strong> <span style={{ color: '#64748b' }}>({cad(sl.amount)})</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              <div style={card}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.5rem', marginBottom: '0.65rem' }}>
                  <h3 style={{ margin: 0, fontSize: '0.96rem', color: '#0f172a' }}>Budget global par catégorie</h3>
                  <span style={{ fontSize: '0.84rem', fontWeight: 700, color: '#0f172a' }}>{cad(globalBudgetPie.total)}</span>
                </div>

                {globalBudgetPie.slices.length === 0 ? (
                  <p style={{ color: '#64748b', margin: 0, fontSize: '0.85rem' }}>
                    Aucune limite de budget définie pour le moment.
                  </p>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap' }}>
                    <svg width="220" height="220" viewBox="0 0 220 220" style={{ flexShrink: 0 }}>
                      {globalBudgetPie.slices.map((sl) => {
                        const active = selCat === sl.category;
                        return (
                          <path
                            key={sl.category}
                            d={sl.pathData}
                            fill={sl.color}
                            stroke={active ? '#0f172a' : '#ffffff'}
                            strokeWidth={active ? 2.5 : 1.5}
                            style={{ cursor: 'pointer', opacity: selCat !== 'all' && !active ? 0.55 : 1 }}
                            onClick={() => setSelCat((p) => (p === sl.category ? 'all' : sl.category))}
                          >
                            <title>{sl.category} : {cad(sl.amount)} ({sl.share.toFixed(1)} % du budget global)</title>
                          </path>
                        );
                      })}
                    </svg>

                    <div style={{ flex: 1, minWidth: 180, display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.82rem' }}>
                      {globalBudgetPie.slices.map((sl) => {
                        const active = selCat === sl.category;
                        return (
                          <div
                            key={sl.category}
                            onClick={() => setSelCat((p) => (p === sl.category ? 'all' : sl.category))}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '0.4rem',
                              padding: '0.2rem 0.35rem',
                              borderRadius: 5,
                              cursor: 'pointer',
                              background: active ? '#eff6ff' : 'transparent',
                              fontWeight: active ? 700 : 400,
                            }}
                          >
                            <span style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              <span style={{ width: 10, height: 10, borderRadius: 2, background: sl.color, flexShrink: 0 }} />
                              <span>{sl.category}</span>
                            </span>
                            <span style={{ whiteSpace: 'nowrap', color: '#334155' }}>
                              <strong>{sl.share.toFixed(1)} %</strong> <span style={{ color: '#64748b' }}>({cad(sl.amount)})</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>


              <div style={card}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '0.65rem', fontSize: '0.8rem', color: '#475569' }}>
                  <h3 style={{ margin: 0, fontSize: '0.96rem', color: '#0f172a' }}>Dépenses vs limite par catégorie</h3>
                  <span>Cliquer · | = limite</span>
                </div>
                {catChart.items.length === 0 ? <p style={{ color: '#64748b', margin: 0 }}>Aucune dépense à afficher.</p> : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                    {catChart.items.map((r) => {
                      const w = catChart.maxScale > 0 ? (r.amount / catChart.maxScale) * 100 : 0;
                      const lim = r.monthlyLimit > 0 && catChart.maxScale > 0 ? Math.min((r.monthlyLimit / catChart.maxScale) * 100, 100) : null;
                      const active = selCat === r.category;
                      return (
                        <div key={r.category} onClick={() => setSelCat((p) => (p === r.category ? 'all' : r.category))} style={{ cursor: 'pointer', padding: '0.25rem 0.35rem', borderRadius: 6, background: active ? '#eff6ff' : 'transparent', outline: active ? '1px solid #3b82f6' : 'none' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.84rem', marginBottom: '0.2rem' }}>
                            <span style={{ fontWeight: active ? 700 : 500 }}>{r.category}</span>
                            <span style={{ color: r.overBudget ? '#b91c1c' : '#334155', fontWeight: r.overBudget ? 600 : 400 }}>{cad(r.amount)}{r.monthlyLimit > 0 ? ` / ${cad(r.monthlyLimit)}` : ` (${r.share.toFixed(1)} %)`}</span>
                          </div>
                          <div style={{ position: 'relative', height: 12, background: '#f1f5f9', borderRadius: 6, overflow: 'hidden' }}>
                            <div style={{ width: `${Math.max(w, 1.5)}%`, height: '100%', background: r.overBudget ? '#dc2626' : '#ef4444', borderRadius: 6 }} />
                            {lim !== null && <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${lim}%`, width: 2, background: '#0f172a' }} />}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

           <div style={card}>
                <h3 style={{ margin: '0 0 0.65rem', fontSize: '0.96rem' }}>Tableau d&apos;analyse mensuelle</h3>
                {monthRows.items.length === 0 ? <p style={{ color: '#64748b', margin: 0 }}>Aucune donnée mensuelle.</p> : (
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', color: '#475569' }}>
                        <th style={{ padding: '0.35rem' }}>Mois</th>
                        <th style={{ padding: '0.35rem', textAlign: 'right' }}>Revenus</th>
                        <th style={{ padding: '0.35rem', textAlign: 'right' }}>Dépenses</th>
                        <th style={{ padding: '0.35rem', textAlign: 'right' }}>Solde</th>
                      </tr>
                    </thead>
                    <tbody>
                      {monthRows.items.map((r) => (
                        <tr key={r.key} onClick={() => setSelMonth((p) => (p === r.key ? 'all' : r.key))} style={{ borderBottom: '1px solid #f1f5f9', cursor: 'pointer', background: selMonth === r.key ? '#eff6ff' : 'transparent' }}>
                          <td style={{ padding: '0.35rem', fontWeight: selMonth === r.key ? 700 : 500 }}>{r.fullLabel}</td>
                          <td style={{ padding: '0.35rem', textAlign: 'right', color: '#15803d' }}>{cad(r.deposits, true)}</td>
                          <td style={{ padding: '0.35rem', textAlign: 'right', color: '#b91c1c' }}>{cad(-r.expenses, true)}</td>
                          <td style={{ padding: '0.35rem', textAlign: 'right', fontWeight: 600, color: r.net >= 0 ? '#15803d' : '#b91c1c' }}>{cad(r.net, true)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>

              <div style={card}>
                <h3 style={{ margin: '0 0 0.65rem', fontSize: '0.96rem' }}>Top marchands (dépenses)</h3>
                {topMerchants.length === 0 ? <p style={{ color: '#64748b', margin: 0 }}>Aucun marchand.</p> : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', fontSize: '0.85rem' }}>
                    {topMerchants.map((m, i) => (
                      <div key={`${m.merchant}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', padding: '0.3rem 0.5rem', borderRadius: 6, background: '#f8fafc', gap: '0.5rem' }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><strong>{i + 1}.</strong> {m.merchant} <span style={{ color: '#64748b', fontSize: '0.78rem' }}>({m.count})</span></span>
                        <span style={{ fontWeight: 600, color: '#b91c1c', flexShrink: 0 }}>{cad(-m.total, true)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </section>

      <section style={{ ...card, marginBottom: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Comparaison par catégorie (mois / année)</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <label htmlFor="compare-cat-select" style={{ fontSize: '0.88rem', color: '#334155', fontWeight: 500 }}>Catégorie :</label>
            <select
              id="compare-cat-select"
              value={compareCat}
              onChange={(e) => setCompareCat(e.target.value)}
              style={{ padding: '0.35rem 0.55rem', borderRadius: 6, border: '1px solid #cbd5e1' }}
            >
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            {compareBudgetLimit > 0 && (
              <span style={{ fontSize: '0.84rem', color: '#475569' }}>Limite mensuelle : <strong>{cad(compareBudgetLimit)}</strong></span>
            )}
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1rem' }}>
          <div>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.94rem' }}>Mois à mois — {compareCat}</h3>
            {catMonthlyComparison.length === 0 ? (
              <p style={{ color: '#64748b', margin: 0, fontSize: '0.86rem' }}>Aucune dépense dans cette catégorie.</p>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '0.35rem' }}>Mois</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>Dépensé</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>vs mois préc.</th>
                  </tr>
                </thead>
                <tbody>
                  {catMonthlyComparison.map((r) => (
                    <tr key={r.key} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.35rem' }}>{r.label} <span style={{ color: '#64748b', fontSize: '0.78rem' }}>({r.count})</span></td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', fontWeight: 600, color: '#b91c1c' }}>{cad(-r.spent, true)}</td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', color: r.diff === null ? '#64748b' : r.diff > 0 ? '#b91c1c' : '#15803d' }}>
                        {r.diff === null ? '—' : `${cad(r.diff, true)}${r.pct !== null ? ` (${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)} %)` : ''}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.94rem' }}>Année à année — {compareCat}</h3>
            {catYearlyComparison.length === 0 ? (
              <p style={{ color: '#64748b', margin: 0, fontSize: '0.86rem' }}>Aucune dépense annuelle dans cette catégorie.</p>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '0.35rem' }}>Année</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>Total</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>Moy. / mois</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>vs année préc.</th>
                  </tr>
                </thead>
                <tbody>
                  {catYearlyComparison.map((r) => (
                    <tr key={r.year} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.35rem', fontWeight: 600 }}>{r.year} <span style={{ color: '#64748b', fontSize: '0.78rem' }}>({r.count})</span></td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', fontWeight: 600, color: '#b91c1c' }}>{cad(-r.spent, true)}</td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', color: '#334155' }}>{cad(-r.avgMonthly, true)}</td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', color: r.diff === null ? '#64748b' : r.diff > 0 ? '#b91c1c' : '#15803d' }}>
                        {r.diff === null ? '—' : `${cad(r.diff, true)}${r.pct !== null ? ` (${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)} %)` : ''}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </section>

      <section style={{ ...card, marginBottom: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap', marginBottom: '0.75rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Comparaison par catégorie (mois / année)</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <label htmlFor="compare-cat-select" style={{ fontSize: '0.88rem', color: '#334155', fontWeight: 500 }}>Catégorie :</label>
            <select
              id="compare-cat-select"
              value={compareCat}
              onChange={(e) => setCompareCat(e.target.value)}
              style={{ padding: '0.35rem 0.55rem', borderRadius: 6, border: '1px solid #cbd5e1' }}
            >
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            {compareBudgetLimit > 0 && (
              <span style={{ fontSize: '0.84rem', color: '#475569' }}>Limite mensuelle : <strong>{cad(compareBudgetLimit)}</strong></span>
            )}
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: '1rem' }}>
          <div>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.94rem' }}>Mois à mois — {compareCat}</h3>
            {catMonthlyComparison.length === 0 ? (
              <p style={{ color: '#64748b', margin: 0, fontSize: '0.86rem' }}>Aucune dépense dans cette catégorie.</p>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '0.35rem' }}>Mois</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>Dépensé</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>vs mois préc.</th>
                  </tr>
                </thead>
                <tbody>
                  {catMonthlyComparison.map((r) => (
                    <tr key={r.key} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.35rem' }}>{r.label} <span style={{ color: '#64748b', fontSize: '0.78rem' }}>({r.count})</span></td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', fontWeight: 600, color: '#b91c1c' }}>{cad(-r.spent, true)}</td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', color: r.diff === null ? '#64748b' : r.diff > 0 ? '#b91c1c' : '#15803d' }}>
                        {r.diff === null ? '—' : `${cad(r.diff, true)}${r.pct !== null ? ` (${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)} %)` : ''}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div>
            <h3 style={{ margin: '0 0 0.5rem', fontSize: '0.94rem' }}>Année à année — {compareCat}</h3>
            {catYearlyComparison.length === 0 ? (
              <p style={{ color: '#64748b', margin: 0, fontSize: '0.86rem' }}>Aucune dépense annuelle dans cette catégorie.</p>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.84rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', color: '#475569' }}>
                    <th style={{ padding: '0.35rem' }}>Année</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>Total</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>Moy. / mois</th>
                    <th style={{ padding: '0.35rem', textAlign: 'right' }}>vs année préc.</th>
                  </tr>
                </thead>
                <tbody>
                  {catYearlyComparison.map((r) => (
                    <tr key={r.year} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '0.35rem', fontWeight: 600 }}>{r.year} <span style={{ color: '#64748b', fontSize: '0.78rem' }}>({r.count})</span></td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', fontWeight: 600, color: '#b91c1c' }}>{cad(-r.spent, true)}</td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', color: '#334155' }}>{cad(-r.avgMonthly, true)}</td>
                      <td style={{ padding: '0.35rem', textAlign: 'right', color: r.diff === null ? '#64748b' : r.diff > 0 ? '#b91c1c' : '#15803d' }}>
                        {r.diff === null ? '—' : `${cad(r.diff, true)}${r.pct !== null ? ` (${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)} %)` : ''}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </section>

      <section style={{ marginBottom: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Résumé par catégorie</h2>
          <button type="button" style={btn} onClick={() => setCollapsed((p) => ({ ...p, summary: !p.summary }))}>{collapsed.summary ? 'Afficher' : 'Réduire'}</button>
        </div>
        {!collapsed.summary && (
          <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.88rem' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', background: '#f8fafc' }}>
                  <th style={{ padding: '0.5rem' }}>Catégorie</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Dépensé</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>% dépenses</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Limite mensuelle ($)</th>
                  <th style={{ padding: '0.5rem', textAlign: 'right' }}>Restant</th>
                </tr>
              </thead>
              <tbody>
                {summaryRows.map((r) => (
                  <tr key={r.category} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '0.45rem 0.5rem' }}>{r.category}</td>
                    <td style={{ padding: '0.45rem 0.5rem', textAlign: 'right', color: '#b91c1c' }}>{cad(-r.spent, true)}</td>
                    <td style={{ padding: '0.45rem 0.5rem', textAlign: 'right', color: '#475569' }}>{r.share.toFixed(1)} %</td>
                    <td style={{ padding: '0.45rem 0.5rem', textAlign: 'right' }}>
                      <input type="number" min={0} step={10} value={r.monthlyLimit || ''} placeholder="0" onChange={(e) => void onBudgetChange(r.category, e.target.value)} style={{ width: 90, textAlign: 'right', padding: '0.2rem 0.35rem', borderRadius: 4, border: '1px solid #cbd5e1' }} />
                    </td>
                    <td style={{ padding: '0.45rem 0.5rem', textAlign: 'right', fontWeight: 600, color: r.remaining < 0 ? '#b91c1c' : '#15803d' }}>{cad(r.remaining, true)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.05rem' }}>Transactions ({visibleTx.length})</h2>
          <button type="button" style={btn} onClick={() => setCollapsed((p) => ({ ...p, tx: !p.tx }))}>{collapsed.tx ? 'Afficher' : 'Réduire'}</button>
        </div>
        {!collapsed.tx && (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.55rem', marginBottom: '0.75rem' }}>
              <input type="search" placeholder="Rechercher..." value={search} onChange={(e) => setSearch(e.target.value)} style={{ padding: '0.35rem 0.55rem', borderRadius: 6, border: '1px solid #cbd5e1', minWidth: 200 }} />
              <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} style={{ padding: '0.35rem 0.5rem', borderRadius: 6, border: '1px solid #cbd5e1' }}>
                <option value="Toutes">Toutes catégories</option>
                {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as 'all' | 'expenses' | 'deposits')} style={{ padding: '0.35rem 0.5rem', borderRadius: 6, border: '1px solid #cbd5e1' }}>
                <option value="all">Tous types</option>
                <option value="expenses">Dépenses seulement</option>
                <option value="deposits">Dépôts / Revenus seulement</option>
              </select>
              <select value={periodFilter} onChange={(e) => setPeriodFilter(e.target.value)} style={{ padding: '0.35rem 0.5rem', borderRadius: 6, border: '1px solid #cbd5e1' }}>
                <option value="Toutes">Toutes périodes / sources</option>
                {periods.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              <select value={sortBy} onChange={(e) => setSortBy(e.target.value as 'order' | 'amount-desc' | 'amount-asc' | 'date')} style={{ padding: '0.35rem 0.5rem', borderRadius: 6, border: '1px solid #cbd5e1' }}>
                <option value="order">Ordre d&apos;import</option>
                <option value="date">Date</option>
                <option value="amount-desc">Montant (plus élevé)</option>
                <option value="amount-asc">Montant (plus petit)</option>
              </select>
            </div>

            {visibleTx.length === 0 ? <p style={{ color: '#64748b' }}>Aucune transaction ne correspond aux filtres.</p> : (
              <div style={{ ...card, padding: 0, overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.86rem' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left', background: '#f8fafc' }}>
                      <th style={{ padding: '0.45rem' }}>Date</th>
                      <th style={{ padding: '0.45rem' }}>Description</th>
                      <th style={{ padding: '0.45rem' }}>Source</th>
                      <th style={{ padding: '0.45rem', textAlign: 'right' }}>Montant</th>
                      <th style={{ padding: '0.45rem' }}>Catégorie</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groupedTx.map((g) => {
                      const isCol = !!collapsedMonths[g.key];
                      const sum = g.items.reduce((s, t) => s + t.amount, 0);
                      return (
                        <Fragment key={g.key}>
                          <tr onClick={() => setCollapsedMonths((p) => ({ ...p, [g.key]: !p[g.key] }))} style={{ background: '#f1f5f9', cursor: 'pointer', fontWeight: 600, borderBottom: '1px solid #e2e8f0' }}>
                            <td colSpan={3} style={{ padding: '0.4rem 0.5rem' }}>{isCol ? '▸' : '▾'} {g.label} ({g.items.length})</td>
                            <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', color: sum >= 0 ? '#15803d' : '#b91c1c' }}>{cad(sum, true)}</td>
                            <td />
                          </tr>
                          {!isCol && g.items.map((tx) => (
                            <tr key={tx.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                              <td style={{ padding: '0.4rem 0.5rem', whiteSpace: 'nowrap', color: '#475569' }}>{fmtDate(tx)}</td>
                              <td style={{ padding: '0.4rem 0.5rem' }}>{tx.description}</td>
                              <td style={{ padding: '0.4rem 0.5rem', color: '#64748b', fontSize: '0.8rem' }}>{periodLabel(tx)}</td>
                              <td style={{ padding: '0.4rem 0.5rem', textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 600, color: tx.amount < 0 ? '#b91c1c' : '#15803d' }}>{cad(tx.amount, true)}</td>
                              <td style={{ padding: '0.4rem 0.5rem' }}>
                                <select value={tx.category} onChange={(e) => void onCategoryChange(tx.id, e.target.value)} style={{ padding: '0.25rem 0.4rem', borderRadius: 4, border: '1px solid #cbd5e1' }}>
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
            )}
          </>
        )}
      </section>
    </main>
  );
}