import React, { useMemo } from 'react';
import { Copy, Download, Printer } from 'lucide-react';
import {
  exportGrkitRecipesTxt,
  exportRecipeJson,
  formatMenuEntryCard,
} from '../../../src/core/exporters.ts';
import { generateCubeLut } from '../../../src/core/lut.ts';
import type { RecipeV1 } from '../../../src/core/recipeV1.ts';

interface ExportViewProps {
  readonly recipe: RecipeV1;
  readonly onNotify: (message: string) => void;
}

function downloadFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'recipe';
}

export function ExportView({ recipe, onNotify }: ExportViewProps) {
  const grkit = useMemo(() => exportGrkitRecipesTxt([recipe]), [recipe]);
  const menuCard = useMemo(() => formatMenuEntryCard(recipe), [recipe]);
  const recipeJson = useMemo(() => exportRecipeJson(recipe), [recipe]);
  const cubePreview = useMemo(() => {
    const small = generateCubeLut(recipe, 5);
    return `${small.split('\n').slice(0, 14).join('\n')}\n... (35,937 triplets in 33³ export)`;
  }, [recipe]);

  const copyText = async (label: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      onNotify(`Copied ${label} to clipboard.`);
    } catch {
      onNotify('Clipboard unavailable in this browser context.');
    }
  };

  return (
    <section aria-label="Export recipe formats">
      <div className="cf-page-head">
        <h1 className="cf-page-title">Export</h1>
        <span className="cf-mono cf-badge">{menuCard.fingerprint}</span>
      </div>

      <div className="cf-export-grid">
        <article className="cf-card">
          <div className="cf-card-head">
            <h2 className="cf-card-name">33³ 3D LUT (.cube)</h2>
            <button
              type="button"
              className="cf-btn cf-btn-primary cf-btn-sm"
              onClick={() => {
                downloadFile(`${slugify(recipe.name)}-33.cube`, generateCubeLut(recipe, 33));
                onNotify('Downloaded 33³ .cube LUT.');
              }}
            >
              <Download size={14} aria-hidden="true" />
              Download .cube
            </button>
          </div>
          <pre className="cf-code-block">{cubePreview}</pre>
        </article>

        <article className="cf-card">
          <div className="cf-card-head">
            <h2 className="cf-card-name">GRKit v1.6.0 RECIPES.TXT</h2>
            <div className="cf-toolbar-group">
              <button
                type="button"
                className="cf-btn cf-btn-sm"
                onClick={() => {
                  downloadFile('RECIPES.TXT', grkit.content);
                  onNotify('Downloaded RECIPES.TXT.');
                }}
              >
                <Download size={14} aria-hidden="true" />
                Download
              </button>
              <button
                type="button"
                className="cf-btn cf-btn-sm cf-btn-quiet"
                onClick={() => void copyText('RECIPES.TXT', grkit.content)}
              >
                <Copy size={14} aria-hidden="true" />
                Copy
              </button>
            </div>
          </div>
          {grkit.warnings.length > 0 && (
            <div className="cf-compat-box" style={{ marginTop: 10 }}>
              {grkit.warnings.join(' ')}
            </div>
          )}
          <pre className="cf-code-block">{grkit.content}</pre>
        </article>

        <article className="cf-card">
          <div className="cf-card-head">
            <h2 className="cf-card-name">Menu Entry Card</h2>
            <div className="cf-toolbar-group">
              <button
                type="button"
                className="cf-btn cf-btn-sm"
                onClick={() => void copyText('menu entry card', menuCard.text)}
              >
                <Copy size={14} aria-hidden="true" />
                Copy text
              </button>
              <button
                type="button"
                className="cf-btn cf-btn-sm cf-btn-quiet"
                onClick={() => window.print()}
              >
                <Printer size={14} aria-hidden="true" />
                Print
              </button>
            </div>
          </div>
          {menuCard.sections.map((section) => (
            <div key={section.title} style={{ marginTop: 12 }}>
              <h3 className="cf-section-title">{section.title}</h3>
              <table className="cf-menu-table">
                <tbody>
                  {section.rows.map(([label, value]) => (
                    <tr key={label}>
                      <td>{label}</td>
                      <td>{value}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </article>

        <article className="cf-card">
          <div className="cf-card-head">
            <h2 className="cf-card-name">Portable RecipeV1 JSON</h2>
            <div className="cf-toolbar-group">
              <button
                type="button"
                className="cf-btn cf-btn-sm"
                onClick={() => {
                  downloadFile(`${slugify(recipe.name)}.recipe.v1.json`, recipeJson, 'application/json');
                  onNotify('Downloaded RecipeV1 JSON.');
                }}
              >
                <Download size={14} aria-hidden="true" />
                Download
              </button>
              <button
                type="button"
                className="cf-btn cf-btn-sm cf-btn-quiet"
                onClick={() => void copyText('RecipeV1 JSON', recipeJson)}
              >
                <Copy size={14} aria-hidden="true" />
                Copy
              </button>
            </div>
          </div>
          <pre className="cf-code-block">{recipeJson}</pre>
        </article>
      </div>
    </section>
  );
}
