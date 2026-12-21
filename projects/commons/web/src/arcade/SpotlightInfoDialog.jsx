import React from 'react';
import {ChevronRight, Star, X} from 'lucide-react';
import {Link} from 'react-router-dom';
import {Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle} from '@/components/ui/dialog';

export default function SpotlightInfoDialog({open, onOpenChange, game, info, renderer, highlights, cover, actions, href}) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogBackdrop className="portal-spot-backdrop" />
    <DialogContent className="portal-spot-dialog max-w-3xl p-0 gap-0 border-0 bg-transparent shadow-none">
      <div className="portal-spot-dialog-art">{cover}</div>
      <div className="portal-spot-dialog-body">
        <p className="portal-spot-eyebrow"><Star size={14} aria-hidden="true" />Xbox · {renderer}</p>
        <DialogTitle className="portal-spot-dialog-title">{game.title}</DialogTitle>
        {info && <p className="portal-spot-byline">{info.by} · {info.year}</p>}
        <DialogDescription className="portal-spot-dialog-summary">{info?.summary || game.description}</DialogDescription>
        <ul className="portal-spot-chips">{highlights.map(item => <li key={item}>{item}</li>)}</ul>
        {info?.controls && <dl className="portal-spot-keys">
          {Object.entries(info.controls).map(([action, value]) => <div key={action}><dt>{action}</dt><dd><kbd>{value}</kbd></dd></div>)}
        </dl>}
        <div className="portal-spot-actions">
          {actions}
          <Link className="portal-spot-more" to={href}>Game page <ChevronRight size={15} aria-hidden="true" /></Link>
        </div>
      </div>
      <DialogClose variant="ghost" size="icon" className="portal-spot-close" aria-label="Close"><X aria-hidden="true" /></DialogClose>
    </DialogContent>
  </Dialog>;
}
