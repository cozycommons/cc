import React from 'react';
import {Link, useNavigate, useSearchParams} from 'react-router-dom';
import {Button} from '@/components/ui/button';

export function usePreviewDigest() {
  const [search] = useSearchParams();
  const digest = search.get('v');
  return /^[a-f0-9]{64}$/.test(digest) ? digest : null;
}

function previewPath(to, digest) {
  if (digest && typeof to === 'string' && /^\/arcade(?:[/?]|$)/.test(to)) {
    const url = new URL(to, window.location.origin);
    url.searchParams.set('v', digest);
    return url.pathname + url.search + url.hash;
  }
  return to;
}

export function ArcadeLink({to, ...props}) {
  return <Link to={previewPath(to, usePreviewDigest())} {...props} />;
}

export function useArcadeNavigate() {
  const navigate = useNavigate();
  const digest = usePreviewDigest();
  return React.useCallback((to, options) => navigate(previewPath(to, digest), options), [navigate, digest]);
}

export function PackagePreview({bundle, unavailable}) {
  const [search] = useSearchParams();
  if (!unavailable && !(bundle?.staged && bundle.preview_digest)) return null;
  const live = new URLSearchParams(search);
  live.delete('v');
  return <aside className="relative z-10 rounded-lg border border-border flex flex-wrap items-center justify-center gap-3 bg-card p-3 text-sm text-foreground">
    {unavailable ? <span>This preview is unavailable.</span> :
      <span>Staged preview <code>{bundle.preview_digest.slice(0, 8)}</code>. Live players still see the active main build.</span>}
    <Button variant="outline" size="sm" render={<Link to={{search: live.toString()}} replace reloadDocument />}>Exit preview</Button>
  </aside>;
}
