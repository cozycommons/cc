import React, {useState} from 'react';
import {Wrench} from 'lucide-react';

function formatTtl(recipe) {
  if (recipe.channel === 'stable') return 'Stable · Pinned';
  if (recipe.status === 'expired') return `${recipe.channel === 'preview' ? 'Preview' : 'Mod'} · Expired`;
  if (typeof recipe.seconds_remaining === 'number') {
    const days = Math.max(1, Math.ceil(recipe.seconds_remaining / 86400));
    return `${recipe.channel === 'preview' ? 'Preview' : 'Mod'} · ${days}d left`;
  }
  return recipe.channel === 'preview' ? 'Preview' : 'Mod';
}

export default function RecipesShelf({recipes, onPlayRecipe, launching}) {
  const [copied, setCopied] = useState(null);
  if (!Array.isArray(recipes) || recipes.length === 0) return null;

  function copyId(recipe) {
    const text = recipe.status === 'ready'
      ? recipe.recipe_id
      : `python sdk/recipe.py verify ${recipe.recipe_id}.recipe.json`;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(recipe.recipe_id);
    setTimeout(() => setCopied(prev => (prev === recipe.recipe_id ? null : prev)), 2000);
  }

  return <section className="portal-panel portal-recipes" aria-labelledby="portal-recipes-heading">
    <h2 id="portal-recipes-heading"><Wrench />Mods &amp; Previews</h2>
    <ul className="portal-recipe-list">
      {recipes.map(recipe => {
        const ready = recipe.status === 'ready' && Boolean(recipe.package_digest);
        return <li key={recipe.recipe_id} className="portal-recipe-card" data-status={recipe.status}>
          <div className="portal-recipe-head">
            <strong>{recipe.title}</strong>
            <span className={`portal-badge portal-badge--${recipe.status}`}>{formatTtl(recipe)}</span>
          </div>
          <p className="portal-recipe-meta">
            <span>{recipe.game_id}</span>
            <code>{recipe.recipe_id}</code>
          </p>
          <div className="portal-recipe-actions">
            {ready ? <button type="button" onClick={() => onPlayRecipe?.(recipe)} disabled={launching}>
              Play build
            </button> : <span className="portal-recipe-rebuild">
              {recipe.status === 'expired' ? 'Build expired · recipe preserved' : 'Recipe registered · awaiting build'}
            </span>}
            <button type="button" className="portal-recipe-copy" onClick={() => copyId(recipe)}>
              {copied === recipe.recipe_id ? 'Copied' : ready ? 'Copy ID' : 'Copy rebuild'}
            </button>
          </div>
        </li>;
      })}
    </ul>
  </section>;
}
