import * as pdfjsLib from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { createWorker } from 'tesseract.js';

const FR_MONTHS: Record<string, string> = {
  janv: '01', jan: '01', janvier: '01',
  fevr: '02', 'févr': '02', fev: '02', 'fév': '02', fevrier: '02', 'février': '02',
  mars: '03', mar: '03',
  avr: '04', avril: '04', apr: '04',
  mai: '05', may: '05',
  juin: '06', jun: '06',
  juil: '07', jul: '07', juillet: '07',
  aout: '08', 'août': '08', aug: '08',
  sept: '09', sep: '09', septembre: '09',
  oct: '10', octobre: '10',
  nov: '11', novembre: '11',
  dec: '12', 'déc': '12', decembre: '12', 'décembre': '12',
};

export function parseStatementDateFr(rawDate: string, fallbackYear = '2026'): string | null {
  const s = rawDate.trim().toLowerCase().replace(/\./g, '');
  // Ex: "févr 21", "15 déc 2026", "21 févr"
  const mMonthDay = s.match(/([a-zàâéèêëîïôùûüç]+)\s+(\d{1,2})(?:\s+(\d{4}))?/i);
  if (mMonthDay) {
    const mo = FR_MONTHS[mMonthDay[1]];
    if (mo) {
      const day = mMonthDay[2].padStart(2, '0');
      const yr = mMonthDay[3] || fallbackYear;
      return `${yr}-${mo}-${day}`;
    }
  }
  const mDayMonth = s.match(/(\d{1,2})\s+([a-zàâéèêëîïôùûüç]+)(?:\s+(\d{4}))?/i);
  if (mDayMonth) {
    const mo = FR_MONTHS[mDayMonth[2]];
    if (mo) {
      const day = mDayMonth[1].padStart(2, '0');
      const yr = mDayMonth[3] || fallbackYear;
      return `${yr}-${mo}-${day}`;
    }
  }
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  return null;
}

export function extractFinalStatementAmount(line: string): number | null {
  // Retirer les pourcentages comme "21,75 %" afin de ne jamais confondre un taux avec un montant
  const withoutPercent = line.replace(/-?\d+(?:[\s\u00a0,]\d{3})*(?:[.,]\d{1,4})\s*%/g, ' ');
  const matches = [...withoutPercent.matchAll(/([+-]?\s*\$?\s*\d{1,3}(?:[\s\u00a0,]\d{3})*(?:[.,]\d{2})|[+-]?\s*\d+(?:[.,]\d{2}))/g)];
  if (matches.length === 0) return null;
  const lastRaw = matches[matches.length - 1][1].replace(/[\s\u00a0$]/g, '').replace(',', '.');
  const num = Number(lastRaw);
  return Number.isFinite(num) ? num : null;
}

export function cleanStatementDescription(desc: string): string {
  return desc
    .replace(/Date\s+de\s+l'opér\.?\s*Date\s+de\s+l'inscr\.?\s*Description\s*Taux\s+d'intérêt\s+annuel\s*Montant\s*\(\$\)/gi, '')
    .replace(/del'opér\.\s*del'inser\.\s*Description\s*Taux\s+d'intérêt\s+annuel\s*Montant\s*\(\$\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}


pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

export interface ExtractedToken {
  x: number;
  str: string;
}

export interface ExtractedLine {
  page: number;
  text: string;
  tokens: ExtractedToken[];
}

async function ocrPageToLines(
  page: pdfjsLib.PDFPageProxy,
  pageNum: number
): Promise<ExtractedLine[]> {
  const viewport = page.getViewport({ scale: 2.0 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);

  const ctx = canvas.getContext('2d');
  if (!ctx) return [];

  await page.render({ canvasContext: ctx, viewport, canvas }).promise;

  const worker = await createWorker('fra', 1, {
    logger: (m) => {
      if (m.status === 'recognizing text' || m.status === 'loading language traineddata') {
        console.log(`[OCR P.${pageNum}] ${m.status} (${Math.round((m.progress ?? 0) * 100)}%)`);
      }
    },
  });

  try {
    const { data } = await worker.recognize(canvas);
    return data.text
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .map((text, idx) => ({
        page: pageNum,
        text,
        tokens: [{ x: idx, str: text }],
      }));
  } finally {
    await worker.terminate();
  }
}

export async function extractLinesFromPdf(file: File): Promise<ExtractedLine[]> {
  try {
    const buffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buffer, verbosity: 0 }).promise;
    const allLines: ExtractedLine[] = [];

    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();

      if (content.items.length === 0) {
        try {
          const ocrLines = await ocrPageToLines(page, pageNum);
          allLines.push(...ocrLines);
        } catch (ocrErr) {
          console.error(`=== ERREUR OCR PAGE ${pageNum} ===`, ocrErr);
          throw ocrErr;
        }
        continue;
      }

      const rows = new Map<number, ExtractedToken[]>();

      for (const item of content.items) {
        if (!('str' in item)) continue;
        const textItem = item as TextItem;
        const str = textItem.str.trim();
        if (!str) continue;

        const x = textItem.transform[4];
        const y = textItem.transform[5];

        let matchedY: number | undefined;
        for (const existingY of rows.keys()) {
          if (Math.abs(existingY - y) <= 4) {
            matchedY = existingY;
            break;
          }
        }

        const key = matchedY ?? y;
        const currentRow = rows.get(key) ?? [];
        currentRow.push({ x, str });
        rows.set(key, currentRow);
      }

      const sortedRows = Array.from(rows.entries()).sort((a, b) => b[0] - a[0]);

      for (const [, cells] of sortedRows) {
        const sortedCells = cells.sort((a, b) => a.x - b.x);
        const lineText = sortedCells
          .map((c) => c.str)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (lineText) {
          allLines.push({ page: pageNum, text: lineText, tokens: sortedCells });
        }
      }
    }

    return allLines;
  } catch (err) {
    console.error('=== ERREUR DETAILLEE EXTRACTION PDF ===', err);
    throw err;
  }
}