import { encodeGrkitRecipesTxt, type GrkitRecipe } from './grkit.ts';
import { CAMERAS, fingerprintRecipe, type RecipeV1 } from './recipeV1.ts';

function formatSigned(value: number): string {
  if (value === 0) return '0';
  return value > 0 ? `+${value}` : `${value}`;
}

export function formatWbShiftText(recipe: RecipeV1): string {
  const cam = CAMERAS[recipe.camera];
  const { a, g } = recipe.wb.shift;
  const parts: string[] = [];
  if (cam.brand === 'fujifilm') {
    if (a !== 0) parts.push(`R ${formatSigned(a)}`);
    if (g !== 0) parts.push(`B ${formatSigned(g)}`);
    return parts.length > 0 ? parts.join(', ') : '0';
  }
  if (a > 0) parts.push(`${cam.wbShiftLabels.aPositive}${a}`);
  else if (a < 0) parts.push(`${cam.wbShiftLabels.aNegative}${Math.abs(a)}`);
  if (g > 0) parts.push(`${cam.wbShiftLabels.gPositive}${g}`);
  else if (g < 0) parts.push(`${cam.wbShiftLabels.gNegative}${Math.abs(g)}`);
  return parts.length > 0 ? parts.join(' ') : '0';
}

export interface GrkitExportResult {
  readonly content: string;
  readonly exportedCount: number;
  readonly byteLength: number;
  readonly warnings: readonly string[];
  readonly grkitRecipes: readonly GrkitRecipe[];
}

export function exportGrkitRecipesTxt(
  recipes: readonly RecipeV1[],
  family?: 'gr4' | 'gr3',
): GrkitExportResult {
  const inferredFamily = family ?? (recipes.length === 1 && recipes[0].camera === 'ricoh-gr3' ? 'gr3' : 'gr4');
  return encodeGrkitRecipesTxt(recipes, inferredFamily);
}

export interface MenuCardSection {
  readonly title: string;
  readonly rows: readonly (readonly [string, string])[];
}

export interface MenuEntryCard {
  readonly title: string;
  readonly cameraLabel: string;
  readonly fingerprint: string;
  readonly sections: readonly MenuCardSection[];
  readonly text: string;
}

export function formatMenuEntryCard(recipe: RecipeV1): MenuEntryCard {
  const cam = CAMERAS[recipe.camera];
  const fp = fingerprintRecipe(recipe);

  const imageRows: [string, string][] = [
    [cam.brand === 'ricoh' ? 'Image Control' : 'Film Simulation', recipe.look.effect],
    ['Saturation / Color', formatSigned(recipe.look.saturation)],
  ];
  if (cam.lookRanges.hue) imageRows.push(['Hue', formatSigned(recipe.look.hue)]);
  if (cam.lookRanges.highLowKey) imageRows.push(['High / Low Key', formatSigned(recipe.look.highLowKey)]);
  imageRows.push(
    ['Contrast', formatSigned(recipe.look.contrast)],
    ['Highlight Tone', formatSigned(recipe.look.contrastHighlight)],
    ['Shadow Tone', formatSigned(recipe.look.contrastShadow)],
    ['Sharpness', formatSigned(recipe.look.sharpness)],
    ['Clarity', formatSigned(recipe.look.clarity)],
  );
  if (cam.lookRanges.shading) imageRows.push(['Peripheral Shading', formatSigned(recipe.look.shading)]);
  if (cam.supportsGrain) imageRows.push(['Grain Effect', recipe.look.grain]);
  if (cam.supportsChromeEffect) imageRows.push(['Color Chrome Effect', recipe.look.chromeEffect]);
  if (cam.supportsChromeBlue) imageRows.push(['Color Chrome FX Blue', recipe.look.chromeBlue]);
  if (recipe.look.dynamicRange !== 'Off') imageRows.push(['Dynamic Range', recipe.look.dynamicRange]);
  if (recipe.look.toning !== 'Off') imageRows.push(['Toning', recipe.look.toning]);
  if (recipe.look.filterEffect !== 'Off') imageRows.push(['Filter Effect', recipe.look.filterEffect]);
  if (recipe.look.exposureBias !== 0) imageRows.push(['Exposure Bias', `${formatSigned(recipe.look.exposureBias)} EV`]);

  const wbRows: [string, string][] = [
    ['Mode', recipe.wb.mode],
    ['Shift', formatWbShiftText(recipe)],
  ];
  if (recipe.wb.kelvin !== null) {
    wbRows.push(['Kelvin', `${recipe.wb.kelvin} K`]);
  }

  const sections: MenuCardSection[] = [
    { title: cam.brand === 'ricoh' ? 'Image Control' : 'Image Quality', rows: imageRows },
    { title: 'White Balance', rows: wbRows },
    {
      title: 'Verification',
      rows: [
        ['Target Camera', cam.label],
        ['Fingerprint', fp],
      ],
    },
  ];

  const textLines: string[] = [
    `${recipe.name} — ${cam.label}`,
    `Fingerprint: ${fp}`,
    '',
  ];
  for (const section of sections) {
    textLines.push(`[${section.title}]`);
    for (const [label, value] of section.rows) {
      textLines.push(`  ${label.padEnd(22)} ${value}`);
    }
    textLines.push('');
  }

  return {
    title: recipe.name,
    cameraLabel: cam.label,
    fingerprint: fp,
    sections,
    text: textLines.join('\n').trimEnd() + '\n',
  };
}

export function exportRecipeJson(recipe: RecipeV1): string {
  return `${JSON.stringify({
    ...recipe,
    fingerprint: fingerprintRecipe(recipe),
  }, null, 2)}\n`;
}
