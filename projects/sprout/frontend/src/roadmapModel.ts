import type { FridgeLibraryItem } from "./api";

export interface CatalogVideo {
  id: string;
  mediaId: string;
  title: string;
  seconds: number;
  bytes: number;
  fridgePath: string;
  fridgeLabel?: string;
  thumbPath: string;
}

export interface CatalogPdf {
  id: string;
  title: string;
  kind?: string;
  pages?: number;
  bytes: number;
  fridgePath: string;
}

export interface CatalogDrill {
  kind: "listen" | "say" | "write";
  fridgeLabel: string;
  fridgePath: string;
  items: number;
}

export interface CatalogLesson {
  id: string;
  title: string;
  order: number;
  unit?: number | null;
  unitTitle?: string;
  week?: number | null;
  sourceModule?: string;
  available?: boolean;
  videos: CatalogVideo[];
  pdfs?: CatalogPdf[];
  notes?: string[];
  drill?: CatalogDrill;
}

export interface CatalogCourse {
  id: string;
  rank: number;
  title: string;
  fridgeLabel: string;
  pdfLabel?: string;
  lessons: CatalogLesson[];
}

export interface SproutFridgeCatalog {
  version: number;
  courses: CatalogCourse[];
}

const CATALOG_LABEL_RE = /^sprout-catalog(?:-v\d+)?$/;

export function findCatalogLibrary(items: readonly FridgeLibraryItem[]): FridgeLibraryItem | null {
  const matches = items.filter((item) => CATALOG_LABEL_RE.test(item.label));
  if (matches.length === 0) return null;
  matches.sort((a, b) => Date.parse(b.published_at || "0") - Date.parse(a.published_at || "0"));
  return matches[0] ?? null;
}
