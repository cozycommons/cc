import React from 'react';

// Quiet icon in the site header that opens the admin settings; render it for admins only.
const AdminEntry = React.forwardRef(function AdminEntry({ open, onClick, controls = 'fx-admin-panel' }, ref) {
  return (
    <button ref={ref} type="button" className="cc-sitebar-icon fx-admin-entry" aria-label="Admin" title="Admin"
      aria-expanded={!!open} aria-controls={open ? controls : undefined} onClick={onClick}>
      <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
        <path d="M3 6h9M15 6h2M3 14h2M8 14h9" />
        <circle cx="13.5" cy="6" r="1.8" /><circle cx="6.5" cy="14" r="1.8" />
      </svg>
    </button>
  );
});

export default AdminEntry;
