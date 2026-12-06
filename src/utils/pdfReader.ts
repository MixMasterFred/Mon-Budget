import * as pdfjsLib from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import { createWorker } from 'tesseract.js';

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