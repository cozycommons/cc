import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { LayoutGrid } from 'lucide-react';
import { lazyPartWithRecovery } from '../lazyWithRecovery.js';
import './ProjectsMenu.css';

const ProjectsMenuPanel = lazyPartWithRecovery(() => import('./ProjectsMenuPanel.jsx'));

export default function ProjectsMenu({ disabled = false }) {
  const [open, setOpen] = useState(false);
  const { key: locationKey } = useLocation();
  const root = useRef(null);
  const trigger = useRef(null);

  useEffect(() => {
    setOpen(false);
  }, [locationKey]);

  useEffect(() => {
    if (!open) return undefined;
    const closeOutside = (event) => { if (!root.current?.contains(event.target)) setOpen(false); };
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  return (
    <div className="cc-projects" ref={root}>
      <button ref={trigger} type="button" className="cc-projects-trigger" aria-label="All projects" title="All projects"
        aria-expanded={open} disabled={disabled} onClick={() => setOpen((value) => !value)}>
        <LayoutGrid size={18} aria-hidden="true" /><span>All projects</span>
      </button>
      {open && !disabled && (
        <nav className="cc-projects-menu" aria-label="All projects">
          <React.Suspense fallback={<p role="status">Loading projects…</p>}>
            <ProjectsMenuPanel onNavigate={() => setOpen(false)} />
          </React.Suspense>
        </nav>
      )}
    </div>
  );
}
