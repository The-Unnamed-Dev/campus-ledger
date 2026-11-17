export interface PdfPage {
  id: number;
  pieces: string[];
  text: string;
}

export interface PdfDocument {
  data: Buffer;
  objects: Map<number, { bodyAt: number; streamAt: number; endobjAt: number }>;
  dictionary(id: number): string;
  stream(id: number): Buffer | null;
  pages: PdfPage[];
  cmap: Map<number, string>;
}

export function readPdf(bytes: Buffer | Uint8Array): PdfDocument;
export function pdfText(bytes: Buffer | Uint8Array): string;
